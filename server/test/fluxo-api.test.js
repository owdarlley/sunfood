// Fluxo completo da API de verdade (Express + rotas + regras), do cadastro ao
// pedido entregue, com um Supabase falso em memória no lugar do banco: nada
// sai da máquina e nada é gravado em produção.
import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";

const P1 = "00000000-0000-4000-8000-000000000001", P2 = "00000000-0000-4000-8000-000000000002", P3 = "00000000-0000-4000-8000-000000000003";

const db = {
  users: {}, // token -> { id, email }
  profiles: [],
  kiosk_settings: [{ id: 1, paused: false, day_closed: false, cancel_window_minutes: 0, min_order_cents: 1000 }],
  kiosk_tables: [1, 2, 3].map((number) => ({ number, active: number !== 2, seats: 4 })),
  products: [
    { id: P1, name: "Batata Frita", category: "Petiscos", price: 25, stock_qty: 3, sold_out: false },
    { id: P2, name: "Água de Coco", category: "Bebidas", price: 8, stock_qty: null, sold_out: false },
    { id: P3, name: "Açaí", category: "Sobremesas", price: 18, stock_qty: null, sold_out: true },
  ],
  categories: ["Bebidas", "Lanches", "Pratos", "Sobremesas", "Petiscos"].map((name, i) => ({ name, position: i + 1, color: "areia" })),
  orders: [],
  order_items: [],
  day_reports: [],
  stripe_settings: [],
  contact_messages: [],
  pending: {}, // e-mails cadastrados que ainda não confirmaram
  passwords: {},
  resent: [],
  resetSent: [],
  banned: {},
};

const TRANSITIONS = { "Na Fila": ["Em Preparo", "Cancelado"], "Em Preparo": ["Pronto"], Pronto: ["Entregue"] };

// Query builder mínimo, com só o que as rotas usam.
function query(table) {
  const filters = [];
  let op = "select", patch = null, rows = null, embed = false, mode = "many", sort = null, max = Infinity, skip = 0;
  const q = {
    select(cols = "*") { if (op === "select") op = "select"; embed = cols.includes("order_items"); return q; },
    insert(r) { op = "insert"; rows = [].concat(r); return q; },
    update(p) { op = "update"; patch = p; return q; },
    delete() { op = "delete"; return q; },
    eq(c, v) { filters.push((r) => r[c] === v); return q; },
    in(c, vs) { filters.push((r) => vs.includes(r[c])); return q; },
    is(c, v) { filters.push((r) => (r[c] ?? null) === v); return q; },
    lt(c, v) { filters.push((r) => r[c] < v); return q; },
    gte(c, v) { filters.push((r) => r[c] != null && r[c] >= v); return q; },
    order(c, { ascending = true } = {}) { sort ??= { c, dir: ascending ? 1 : -1 }; return q; },
    limit(n) { max = n; return q; },
    range(a, b) { skip = a; max = b - a + 1; return q; },
    single() { mode = "single"; return q; },
    maybeSingle() { mode = "maybe"; return q; },
    then(ok, fail) { return Promise.resolve(run()).then(ok, fail); },
  };
  function run() {
    const all = db[table];
    let out;
    const err = checkConstraints(table, op, op === "insert" ? rows : patch, op === "insert" ? [] : all.filter((r) => filters.every((f) => f(r))));
    if (err) return { data: null, error: err };
    if (op === "insert") { out = rows.map((r) => ({ id: "n" + Math.random().toString(36).slice(2), ...r })); all.push(...out); }
    else {
      out = all.filter((r) => filters.every((f) => f(r)));
      if (op === "update") out.forEach((r) => Object.assign(r, patch));
      if (op === "delete") db[table] = all.filter((r) => !out.includes(r));
    }
    if (sort) out = [...out].sort((a, b) => (a[sort.c] > b[sort.c] ? 1 : a[sort.c] < b[sort.c] ? -1 : 0) * sort.dir);
    out = out.slice(skip, skip + max);
    out = out.map((r) => (embed ? { ...r, order_items: db.order_items.filter((i) => i.order_id === r.id) } : { ...r }));
    if (mode === "many") return { data: out, error: null };
    if (!out.length) return { data: null, error: mode === "single" ? { message: "no rows" } : null };
    return { data: out[0], error: null };
  }
  return q;
}

// O que o banco garante nas categorias: nome único (sem diferenciar
// maiúsculas), produto só em categoria que existe, renomear leva os produtos
// junto e excluir só sem item ativo (os arquivados ficam sem categoria).
function checkConstraints(table, op, data, hit) {
  if (table === "products" && op !== "delete"
      && [].concat(data || []).some((r) => r.category !== undefined && !db.categories.some((c) => c.name === r.category)))
    return { code: "23503", message: "fk" };
  if (table !== "categories") return null;
  if (op === "delete") {
    // categories_guard: a última categoria não sai.
    if (hit.length && db.categories.length <= 1) return { code: "23514", message: "last_category" };
    const names = hit.map((c) => c.name);
    if (db.products.some((p) => names.includes(p.category) && !p.archived_at)) return { code: "23514", message: "check" };
    db.products.filter((p) => names.includes(p.category)).forEach((p) => (p.category = null));
    return null;
  }
  for (const r of [].concat(data || [])) {
    // categories_guard: posição 0 = no fim da lista.
    if (op === "insert" && r.position === 0) r.position = Math.max(0, ...db.categories.map((c) => c.position)) + 1;
    if (r.name === undefined) continue;
    if (db.categories.some((c) => !hit.includes(c) && c.name.toLowerCase() === r.name.toLowerCase()))
      return { code: "23505", message: "unique" };
    if (op === "update") for (const c of hit) db.products.filter((p) => p.category === c.name).forEach((p) => (p.category = r.name));
  }
  return null;
}

function setStatus(id, status, actor) {
  const o = db.orders.find((x) => x.id === id);
  if (!(TRANSITIONS[o.status] || []).includes(status)) return { error: { message: "invalid_transition" } };
  if (status === "Cancelado") {
    for (const it of db.order_items.filter((i) => i.order_id === id)) {
      const p = db.products.find((x) => x.id === it.product_id);
      if (p.stock_qty !== null) p.stock_qty += it.qty;
    }
  }
  o.status = status;
  if (status === "Entregue") Object.assign(o, { delivered_by: actor ?? null, delivered_at: new Date().toISOString() });
  return { data: null, error: null };
}

const rpc = async (name, args) => {
  if (name === "create_order") {
    const p = args.payload;
    for (const it of p.items) {
      const prod = db.products.find((x) => x.id === it.productId);
      if (prod.stock_qty !== null && prod.stock_qty < it.qty) return { error: { message: "out_of_stock:" + prod.name } };
    }
    const id = "o" + (db.orders.length + 1);
    db.orders.push({ id, daily_number: db.orders.length + 1, customer_id: p.customerId, waiter_id: p.waiterId ?? null, table_number: p.tableNumber, status: "Na Fila", subtotal: p.subtotal,
      total: p.total, note: p.note, payment_method: p.paymentMethod || "pix", payment_status: "pending",
      created_at: new Date().toISOString(), order_day: new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }) });
    for (const it of p.items) {
      db.order_items.push({ order_id: id, product_id: it.productId, name: it.name, price: it.price, qty: it.qty });
      const prod = db.products.find((x) => x.id === it.productId);
      if (prod.stock_qty !== null) prod.stock_qty -= it.qty;
    }
    return { data: { id }, error: null };
  }
  if (name === "set_table_count") {
    // Igual à função do banco: cria as que faltam, apaga as que sobram sem pedido.
    const n = args.p_count;
    db.kiosk_settings[0].table_count = n;
    for (let i = 1; i <= n; i++) if (!db.kiosk_tables.some((t) => t.number === i)) db.kiosk_tables.push({ number: i, active: true, seats: 4 });
    db.kiosk_tables = db.kiosk_tables.filter((t) => t.number <= n || db.orders.some((o) => o.table_number === t.number));
    return { data: n, error: null };
  }
  if (name === "delete_or_archive_product") {
    // Igual à função do banco: apaga se nenhum pedido usa, senão arquiva.
    const p = db.products.find((x) => x.id === args.p_id && !x.archived_at);
    if (!p) return { error: { message: "product_not_found" } };
    if (db.order_items.some((i) => i.product_id === p.id)) {
      Object.assign(p, { archived_at: new Date().toISOString(), sold_out: false });
      return { data: { action: "archived", imageUrl: p.image_url ?? null }, error: null };
    }
    db.products = db.products.filter((x) => x !== p);
    return { data: { action: "deleted", imageUrl: p.image_url ?? null }, error: null };
  }
  if (name === "reorder_categories") {
    const names = args.p_names;
    if (names.length !== db.categories.length || db.categories.some((c) => !names.includes(c.name)))
      return { error: { message: "category_list_mismatch" } };
    db.categories.forEach((c) => (c.position = names.indexOf(c.name) + 1));
    return { data: null, error: null };
  }
  if (name === "set_order_status") return setStatus(args.p_order_id, args.p_status, args.p_actor);
  if (name === "waiter_metrics") {
    // Conta simples em memória (o banco filtra também pelo período).
    const mine = (k) => db.orders.filter((o) => o[k] === args.p_waiter);
    const launched = mine("waiter_id").filter((o) => o.status !== "Cancelado");
    return { data: { from: "2026-10-09", to: "2026-10-09", delivered: mine("delivered_by").length, avgDeliverMin: "2.5",
      launched: launched.length, launchedTotal: String(launched.reduce((a, o) => a + o.total, 0)), received: "0",
      byDay: Array.from({ length: args.p_days }, (_, i) => ({ date: "d" + i, delivered: 0, launched: 0 })) }, error: null };
  }
  if (name === "close_day") {
    if (db.kiosk_settings[0].day_closed) return { error: { message: "day_already_closed" } };
    db.kiosk_settings[0].day_closed = true;
    return { data: { id: "r1", totalOrders: db.orders.length }, error: null };
  }
  if (name === "sales_report") {
    db.lastReportDays = args.p_days;
    // O Postgres devolve numeric como texto no JSON; a rota converte.
    return { data: { from: "2026-10-05", to: "2026-10-05", revenue: "80.00", orders: 2, avgTicket: "40.00", itemsSold: "7",
      topProducts: [{ name: "Água de Coco", qty: "6", revenue: "60.00" }],
      byHour: Array.from({ length: 24 }, (_, hour) => ({ hour, orders: hour === 12 ? 2 : 0, revenue: hour === 12 ? "80.00" : 0 })),
      byDay: [{ date: "2026-10-05", orders: 2, revenue: "80.00" }] }, error: null };
  }
  return { data: {}, error: null };
};

const auth = {
  async getUser(token) {
    const u = db.users[token];
    return u ? { data: { user: { ...u, banned_until: db.banned[u.email] ? "2126-01-01T00:00:00Z" : null } }, error: null } : { data: null, error: { message: "bad token" } };
  },
  async signUp({ email, password, options }) {
    if (db.passwords[email]) return { data: {}, error: { message: "User already registered" } };
    const id = "u" + (db.profiles.length + 1);
    db.passwords[email] = password;
    db.pending[email] = true;
    // Igual ao trigger handle_new_user do banco.
    db.profiles.push({ id, email, name: options.data.name, role: "cliente", phone: options.data.phone,
      cpf: options.data.cpf ?? null, birth_date: options.data.birth_date, terms_accepted_at: options.data.terms_accepted_at });
    return { data: { user: { id }, session: null }, error: null };
  },
  async signInWithPassword({ email, password }) {
    if (db.passwords[email] !== password) return { data: {}, error: { message: "Invalid login" } };
    if (db.banned[email]) return { data: {}, error: { code: "user_banned", message: "User is banned" } };
    if (db.pending[email]) return { data: {}, error: { code: "email_not_confirmed", message: "Email not confirmed" } };
    const prof = db.profiles.find((p) => p.email === email);
    const token = "tok-" + prof.id;
    db.users[token] = { id: prof.id, email };
    return { data: { user: { id: prof.id, email }, session: { access_token: token, refresh_token: "r" } }, error: null };
  },
  async resend({ email }) { db.resent.push(email); return { error: null }; },
  async resetPasswordForEmail(email) { db.resetSent.push(email); return { error: null }; },
  admin: {
    async signOut(token, scope) { (db.signOuts ||= []).push([token, scope]); return { error: null }; },
    async getUserById(id) {
      const p = db.profiles.find((x) => x.id === id);
      return { data: { user: p && { id, email: p.email, app_metadata: { providers: p.providers || ["email"] },
        banned_until: db.banned[p.email] ? "2126-01-01T00:00:00Z" : null } }, error: null };
    },
    async updateUserById(id, attrs) {
      const p = db.profiles.find((x) => x.id === id);
      if (attrs.password) db.passwords[p.email] = attrs.password;
      if (attrs.ban_duration) db.banned[p.email] = attrs.ban_duration !== "none";
      return { data: { user: { id } }, error: null };
    },
    async createUser({ email, password, user_metadata }) {
      if (db.passwords[email]) return { data: { user: null }, error: { code: "email_exists", message: "already registered" } };
      const id = "w" + (db.profiles.length + 1);
      db.passwords[email] = password;
      // Igual ao trigger handle_new_user: nasce cliente.
      db.profiles.push({ id, email, name: user_metadata.name, role: "cliente" });
      return { data: { user: { id, email } }, error: null };
    },
    async deleteUser(id) {
      const gone = db.profiles.find((p) => p.id === id);
      if (gone) delete db.passwords[gone.email];
      db.profiles = db.profiles.filter((p) => p.id !== id);
      // ON DELETE SET NULL
      for (const o of db.orders) for (const k of ["customer_id", "waiter_id", "delivered_by"]) if (o[k] === id) o[k] = null;
      for (const [t, u] of Object.entries(db.users)) if (u.id === id) delete db.users[t];
      return { error: null };
    },
  },
};

// Storage falso: guarda os arquivos enviados (e apagados) em memória.
const uploads = [];
const removed = [];
const storage = {
  from: (bucket) => ({
    async upload(path, body, opts) { uploads.push({ bucket, path, body, opts }); return { data: { path }, error: null }; },
    async remove(paths) { removed.push(...paths.map((path) => ({ bucket, path }))); return { data: [], error: null }; },
  }),
};

const fake = { from: (t) => query(t), rpc, auth, storage };
mock.module("../src/supabase.js", { namedExports: { supabaseAdmin: fake, supabaseAuth: fake } });
// E-mail falso: guarda o que a API mandaria pela Resend.
const sentEmails = [];
let emailOn = true, emailFails = false;
mock.module("../src/email.js", {
  namedExports: {
    emailConfigured: () => emailOn,
    sendEmail: async (m) => {
      if (emailFails) throw new Error("resend fora do ar");
      sentEmails.push(m);
      return { id: "e" + sentEmails.length };
    },
  },
});

let base, server;
before(async () => {
  process.env.SUPABASE_URL = "https://teste.supabase.co";
  delete process.env.STRIPE_SECRET_KEY; // pagamentos no modo provisório
  const { app } = await import("../src/app.js");
  server = app.listen(0);
  await new Promise((r) => server.on("listening", r));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

async function api(method, path, body, token, ip) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(ip ? { "X-Forwarded-For": ip } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function staff(role) {
  const id = role + "-1";
  db.profiles.push({ id, email: role + "@sunfood.com", name: role, role });
  db.users["tok-" + id] = { id, email: role + "@sunfood.com" };
  return "tok-" + id;
}

const ana = { name: "Ana Teste", email: "ana@teste.com", password: "senha-forte-123", phone: "11999999999",
  cpf: "529.982.247-25", birthDate: "2000-01-01", termsAccepted: true };
let anaToken;

test("JSON malformado responde 400 e origem não permitida responde 403", async () => {
  let res = await fetch(base + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{quebrado" });
  assert.equal(res.status, 400);
  res = await fetch(base + "/health", { headers: { Origin: "https://site-qualquer.com" } });
  assert.equal(res.status, 403);
});

test("cadastro cria conta e pede confirmação por e-mail", async () => {
  const r = await api("POST", "/auth/signup", ana);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.requiresEmailConfirmation, true);
  assert.equal(db.profiles.find((p) => p.email === ana.email).cpf, "52998224725", "grava só os dígitos");
  const again = await api("POST", "/auth/signup", { ...ana, cpf: "111.444.777-35" });
  assert.equal(again.status, 400);
  assert.match(again.body.error, /já tem cadastro/);
});

test("cadastro recusa CPF inválido ou de outra conta", async () => {
  const outra = { ...ana, email: "outra@teste.com" };
  for (const cpf of ["123.456.789-00", "111.111.111-11", "5299822472", ""]) {
    const r = await api("POST", "/auth/signup", { ...outra, cpf });
    assert.equal(r.status, 400, cpf);
    assert.equal(r.body.details[0].path[0], "cpf", cpf);
  }
  const r = await api("POST", "/auth/signup", outra);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /CPF já está cadastrado/);
  assert.ok(!db.passwords[outra.email], "não cria a conta");
});

test("login com e-mail não confirmado avisa e permite reenviar", async () => {
  const r = await api("POST", "/auth/login", { email: ana.email, password: ana.password });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "email_not_confirmed");
  const wrong = await api("POST", "/auth/login", { email: ana.email, password: "errada-123" });
  assert.equal(wrong.status, 401, "senha errada não pode revelar que falta confirmar");
  const re = await api("POST", "/auth/resend-confirmation", { email: ana.email });
  assert.equal(re.status, 200);
  assert.deepEqual(db.resent, [ana.email]);
});

test("depois de confirmar, login entra como cliente", async () => {
  delete db.pending[ana.email];
  const r = await api("POST", "/auth/login", { email: ana.email, password: ana.password });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.role, "cliente");
  assert.equal(r.body.user.profileComplete, true);
  anaToken = r.body.token;
  const me = await api("GET", "/auth/me", null, anaToken);
  assert.equal(me.body.user.email, ana.email);
});

test("esqueci minha senha: avisa e-mail sem conta e conta só do Google", async () => {
  const ok = await api("POST", "/auth/forgot-password", { email: " ANA@teste.com " });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(db.resetSent, ["ana@teste.com"], "manda o link para a conta certa");
  const nope = await api("POST", "/auth/forgot-password", { email: "ana@tste.com" });
  assert.equal(nope.status, 404);
  assert.equal(nope.body.code, "email_not_found");
  assert.match(nope.body.error, /Não encontramos uma conta/);
  db.profiles.push({ id: "g-1", email: "bia@gmail.com", name: "Bia", role: "cliente", providers: ["google"] });
  const google = await api("POST", "/auth/forgot-password", { email: "bia@gmail.com" });
  assert.equal(google.status, 400);
  assert.equal(google.body.code, "google_account");
  assert.equal(db.resetSent.length, 1, "não manda e-mail nos casos de erro");
});

test("esqueci minha senha pelo CPF: manda pro e-mail da conta sem revelar se ela existe", async () => {
  const sent = db.resetSent.length;
  // IP próprio: o limite de 5 pedidos por IP já foi gasto no teste anterior.
  const forgot = (body) => api("POST", "/auth/forgot-password", body, null, "10.0.0.9");
  const ok = await forgot({ cpf: "529.982.247-25" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(db.resetSent.at(-1), "ana@teste.com", "link vai pro e-mail cadastrado");
  assert.ok(!JSON.stringify(ok.body).includes("teste.com"), "não expõe o e-mail, nem mascarado");
  const nope = await forgot({ cpf: "111.444.777-35" });
  assert.deepEqual([nope.status, nope.body], [ok.status, ok.body], "CPF sem conta responde igual");
  const bad = await forgot({ cpf: "123.456.789-00" });
  assert.equal(bad.status, 400);
  const empty = await forgot({});
  assert.equal(empty.status, 400);
  db.profiles.push({ id: "g-2", email: "caio@gmail.com", cpf: "39053344705", name: "Caio", role: "cliente", providers: ["google"] });
  const google = await forgot({ cpf: "390.533.447-05" });
  assert.deepEqual([google.status, google.body], [ok.status, ok.body], "conta só do Google responde igual");
  db.profiles.pop();
  assert.equal(db.resetSent.length, sent + 1, "só manda e-mail no caso certo");
});

test("esqueci minha senha: limite de pedidos por IP vale pro CPF também", async () => {
  let last;
  for (let i = 0; i < 21; i++) last = await api("POST", "/auth/forgot-password", { cpf: "111.444.777-35" }, null, "10.0.0.10");
  assert.equal(last.status, 429);
});

test("login: só as tentativas erradas contam, e também por e-mail (auditoria M10)", async () => {
  db.passwords["limite@teste.com"] = "Certa@123";
  db.profiles.push({ id: "lim-1", email: "limite@teste.com", name: "Lim", role: "cliente" });
  // Logins certos no mesmo IP não gastam o limite.
  for (let i = 0; i < 12; i++) {
    assert.equal((await api("POST", "/auth/login", { email: "limite@teste.com", password: "Certa@123" }, null, "10.7.0.1")).status, 200);
  }
  // Erros espalhados por IPs diferentes na mesma conta param no 11º.
  let last;
  for (let i = 0; i < 11; i++) last = await api("POST", "/auth/login", { email: "limite@teste.com", password: "errada" }, null, "10.7.1." + i);
  assert.equal(last.status, 429);
  // Outra conta no mesmo IP continua entrando.
  assert.equal((await api("POST", "/auth/login", { email: "outra@teste.com", password: "Errada@123" }, null, "10.7.1.3")).status, 401);
  db.profiles.pop();
});

test("cardápio mostra estoque e esgotado", async () => {
  const r = await api("GET", "/products");
  const byName = Object.fromEntries(r.body.map((p) => [p.name, p]));
  assert.equal(byName["Batata Frita"].stockQty, 3);
  assert.equal(byName["Açaí"].soldOut, true);
});

test("regras do pedido: mínimo, esgotado, estoque, mesa inativa", async () => {
  const pedir = (items, tableNumber = 1) => api("POST", "/orders", { tableNumber, items, paymentMethod: "entrega" }, anaToken);
  let r = await pedir([{ productId: P2, qty: 1 }]);
  assert.equal(r.status, 422, "R$ 8 é abaixo do mínimo de R$ 10");
  assert.match(r.body.error, /Pedido mínimo de R\$ 10,00/);
  r = await pedir([{ productId: P3, qty: 1 }]);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /indisponível/);
  r = await pedir([{ productId: P1, qty: 4 }]);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /restam 3/);
  r = await pedir([{ productId: P1, qty: 1 }], 2);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /inativa/);
});

test("admin muda o pedido mínimo e o cliente sente na hora", async () => {
  const admin = staff("admin");
  let r = await api("PATCH", "/kiosk-settings/min-order", { minOrder: 5 }, admin);
  assert.equal(r.status, 200);
  assert.equal(r.body.minOrder, 5);
  r = await api("POST", "/orders", { tableNumber: 1, items: [{ productId: P2, qty: 1 }], paymentMethod: "entrega" }, anaToken);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(Number.isInteger(r.body.number) && r.body.number > 0, "pedido vem com o número curto do dia");
  await api("PATCH", "/kiosk-settings/min-order", { minOrder: 10 }, admin);
  r = await api("PATCH", "/kiosk-settings/min-order", { minOrder: 10 }, anaToken);
  assert.equal(r.status, 403, "cliente não pode mudar o mínimo");
});

test("admin desliga o pedido mínimo sem perder o valor", async () => {
  const admin = staff("admin");
  let r = await api("PATCH", "/kiosk-settings/min-order", {}, admin);
  assert.equal(r.status, 400, "precisa mandar o valor ou o liga/desliga");
  r = await api("PATCH", "/kiosk-settings/min-order", { enabled: "não" }, admin);
  assert.equal(r.status, 400);
  r = await api("PATCH", "/kiosk-settings/min-order", { enabled: false }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.minOrderEnabled, false);
  assert.equal(r.body.minOrder, 10, "o valor fica guardado");
  r = await api("GET", "/kiosk-settings");
  assert.equal(r.body.minOrderEnabled, false);
  r = await api("POST", "/orders", { tableNumber: 1, items: [{ productId: P2, qty: 1 }], paymentMethod: "entrega" }, anaToken);
  assert.equal(r.status, 201, "desligado: pedido abaixo do valor passa");
  r = await api("PATCH", "/kiosk-settings/min-order", { enabled: true }, admin);
  assert.equal(r.body.minOrderEnabled, true);
  r = await api("POST", "/orders", { tableNumber: 1, items: [{ productId: P2, qty: 1 }], paymentMethod: "entrega" }, anaToken);
  assert.equal(r.status, 422, "ligado de novo: volta a barrar");
});

let pixOrder;
test("admin muda a localização do quiosque e o cliente vê", async () => {
  const admin = "tok-admin-1";
  let r = await api("GET", "/kiosk-settings");
  assert.equal(r.body.location.name, "Quiosque SunFood · Praia do Forte", "sem coluna no banco: texto padrão");
  const novo = { name: "SunFood na Faculdade", address: "Av. Brasil, 100 - Centro, Santos - SP", hours: "Seg. a sex., 8h às 22h." };
  r = await api("PATCH", "/kiosk-settings/location", novo, anaToken);
  assert.equal(r.status, 403, "cliente não muda a localização");
  r = await api("PATCH", "/kiosk-settings/location", { ...novo, address: "  " }, admin);
  assert.equal(r.status, 400);
  r = await api("PATCH", "/kiosk-settings/location", { ...novo, name: "x".repeat(81) }, admin);
  assert.equal(r.status, 400);
  r = await api("PATCH", "/kiosk-settings/location", { ...novo, name: "  SunFood na Faculdade  " }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.location, novo);
  r = await api("GET", "/kiosk-settings");
  assert.deepEqual(r.body.location, novo);
});

test("admin escolhe quantas mesas existem e o pedido respeita", async () => {
  const admin = "tok-admin-1";
  const pedir = (tableNumber) => api("POST", "/orders", { tableNumber, items: [{ productId: P2, qty: 2 }], paymentMethod: "entrega" }, anaToken);
  let r = await api("PATCH", "/kiosk-settings/table-count", { count: 5 }, anaToken);
  assert.equal(r.status, 403, "cliente não muda a quantidade de mesas");
  r = await api("PATCH", "/kiosk-settings/table-count", { count: 0 }, admin);
  assert.equal(r.status, 400);
  r = await api("PATCH", "/kiosk-settings/table-count", { count: 2.5 }, admin);
  assert.equal(r.status, 400);
  r = await api("PATCH", "/kiosk-settings/table-count", { count: 5 }, admin);
  assert.equal(r.status, 200);
  assert.equal(r.body.tableCount, 5);
  r = await api("GET", "/tables");
  assert.deepEqual(r.body.map((t) => t.number), [1, 2, 3, 4, 5]);
  r = await pedir(6);
  assert.equal(r.status, 404);
  assert.match(r.body.error, /Mesa 6 não existe\. O quiosque tem mesas de 1 a 5/);
  r = await pedir(5);
  assert.equal(r.status, 201, "mesa nova já aceita pedido");
  r = await api("PATCH", "/kiosk-settings/table-count", { count: 3 }, admin);
  assert.equal(r.status, 200);
  r = await api("GET", "/tables");
  assert.deepEqual(r.body.map((t) => t.number), [1, 2, 3], "mesa 5 tem pedido: fica guardada mas some da lista");
  r = await pedir(5);
  assert.equal(r.status, 404);
  r = await api("GET", "/kiosk-settings");
  assert.equal(r.body.tableCount, 3);
});

test("PIX provisório: aprovado na hora e vai para a cozinha", async () => {
  let r = await api("POST", "/orders", { tableNumber: 1, items: [{ productId: P1, qty: 2 }], paymentMethod: "pix" }, anaToken);
  assert.equal(r.status, 201);
  assert.equal(r.body.total, 50);
  pixOrder = r.body.id;
  const cozinha = staff("cozinha");
  let fila = await api("GET", "/orders", null, cozinha);
  assert.ok(!fila.body.some((o) => o.id === pixOrder), "PIX não pago não aparece na cozinha");
  // Sem chave do provedor, só aprova de graça com ALLOW_PROVISIONAL_PAYMENTS=1
  // (auditoria M12), e nunca em produção.
  r = await api("POST", `/payments/pix/${pixOrder}`, {}, anaToken);
  assert.equal(r.status, 503, "sem a variável, não aprova");
  process.env.ALLOW_PROVISIONAL_PAYMENTS = "1";
  process.env.VERCEL_ENV = "production";
  r = await api("POST", `/payments/pix/${pixOrder}`, {}, anaToken);
  delete process.env.VERCEL_ENV;
  assert.equal(r.status, 503);
  assert.equal(db.orders.find((o) => o.id === pixOrder).payment_status, "pending");
  r = await api("POST", `/payments/pix/${pixOrder}`, {}, anaToken);
  assert.equal(r.body.provisional, true);
  fila = await api("GET", "/orders", null, cozinha);
  assert.ok(fila.body.some((o) => o.id === pixOrder && o.paymentProvider === "provisorio"));
  assert.equal(fila.body.find((o) => o.id === pixOrder).customerName, "Ana Teste", "cozinha vê o nome de quem pediu");
  assert.equal(db.products[0].stock_qty, 1, "estoque baixou 2");
});

test("cozinha leva o pedido até Entregue e não pula etapas", async () => {
  const cozinha = "tok-cozinha-1";
  let r = await api("PATCH", `/orders/${pixOrder}/status`, { status: "Pronto" }, cozinha);
  assert.equal(r.status, 422);
  for (const s of ["Em Preparo", "Pronto", "Entregue"]) {
    r = await api("PATCH", `/orders/${pixOrder}/status`, { status: s }, cozinha);
    assert.equal(r.status, 200, s);
  }
  r = await api("POST", `/orders/${pixOrder}/cancel`, {}, anaToken);
  assert.equal(r.status, 409, "pedido entregue não pode ser cancelado");
});

test("cliente cancela pedido na fila, estoque volta, e prazo é respeitado", async () => {
  let r = await api("POST", "/orders", { tableNumber: 3, items: [{ productId: P1, qty: 1 }], paymentMethod: "entrega" }, anaToken);
  const id = r.body.id;
  assert.equal(db.products[0].stock_qty, 0);
  const outra = staff("cliente");
  r = await api("POST", `/orders/${id}/cancel`, {}, outra);
  assert.equal(r.status, 403, "outro cliente não cancela pedido alheio");
  r = await api("POST", `/orders/${id}/cancel`, {}, anaToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, "Cancelado");
  assert.equal(db.products[0].stock_qty, 1);

  r = await api("POST", "/orders", { tableNumber: 3, items: [{ productId: P2, qty: 2 }], paymentMethod: "entrega" }, anaToken);
  const late = r.body.id;
  db.orders.find((o) => o.id === late).created_at = new Date(Date.now() - 10 * 60000).toISOString();
  await api("PATCH", "/kiosk-settings/cancel-window", { minutes: 5 }, "tok-admin-1");
  r = await api("POST", `/orders/${late}/cancel`, {}, anaToken);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /prazo/);
  await api("PATCH", "/kiosk-settings/cancel-window", { minutes: 0 }, "tok-admin-1");
});

test("admin anota pagamento recebido na entrega", async () => {
  const entrega = db.orders.find((o) => o.payment_method === "entrega" && o.status === "Na Fila");
  let r = await api("PATCH", `/orders/${entrega.id}/payment-received`, { receivedWith: "dinheiro" }, "tok-admin-1");
  assert.equal(r.status, 200);
  assert.equal(r.body.paymentStatus, "approved");
  r = await api("PATCH", `/orders/${pixOrder}/payment-received`, { receivedWith: "dinheiro" }, "tok-admin-1");
  assert.equal(r.status, 409, "PIX não é pagamento na entrega");
});

test("quiosque pausado e dia encerrado recusam pedidos", async () => {
  const admin = "tok-admin-1";
  const pedir = () => api("POST", "/orders", { tableNumber: 1, items: [{ productId: P2, qty: 2 }], paymentMethod: "entrega" }, anaToken);
  await api("PATCH", "/kiosk-settings/pause", { paused: true }, admin);
  let r = await pedir();
  assert.equal(r.status, 409);
  assert.match(r.body.error, /pausado/);
  await api("PATCH", "/kiosk-settings/pause", { paused: false }, admin);
  r = await api("POST", "/close-day", null, admin);
  assert.equal(r.status, 201);
  r = await api("POST", "/close-day", null, admin);
  assert.equal(r.status, 409);
  r = await pedir();
  assert.equal(r.status, 409);
  assert.match(r.body.error, /encerrou o dia/);
  r = await api("GET", "/kiosk-settings");
  assert.equal(r.body.dayClosed, true);
  await api("POST", "/reopen-day", null, admin);
  r = await pedir();
  assert.equal(r.status, 201);
});

test("login com Google: completa telefone, CPF, nascimento e termos antes de pedir", async () => {
  // O Supabase cria a conta direto no retorno do Google; o trigger só tem nome e e-mail.
  db.profiles.push({ id: "g1", email: "bia@gmail.com", name: "Bia Google", role: "cliente",
    phone: null, birth_date: null, terms_accepted_at: null });
  db.users["tok-g1"] = { id: "g1", email: "bia@gmail.com" };
  let r = await api("GET", "/auth/me", null, "tok-g1");
  assert.equal(r.body.user.profileComplete, false);
  r = await api("POST", "/orders", { tableNumber: 1, items: [{ productId: P2, qty: 2 }], paymentMethod: "entrega" }, "tok-g1");
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "profile_incomplete");
  const dados = { name: "Bia Google", phone: "11988887777", cpf: "111.444.777-35", birthDate: "2015-01-01", termsAccepted: true };
  r = await api("POST", "/auth/complete-profile", dados, "tok-g1");
  assert.equal(r.status, 400, "menor de idade não completa");
  r = await api("POST", "/auth/complete-profile", { ...dados, birthDate: "1999-05-05", cpf: "111.444.777-36" }, "tok-g1");
  assert.equal(r.status, 400, "CPF com dígito errado não completa");
  r = await api("POST", "/auth/complete-profile", { ...dados, birthDate: "1999-05-05", cpf: ana.cpf }, "tok-g1");
  assert.equal(r.status, 409, "CPF de outra conta não completa");
  r = await api("POST", "/auth/complete-profile", { ...dados, birthDate: "1999-05-05", termsAccepted: false }, "tok-g1");
  assert.equal(r.status, 400, "sem aceitar os termos não completa");
  r = await api("POST", "/auth/complete-profile", { ...dados, birthDate: "1999-05-05" }, "tok-g1");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.profileComplete, true);
  assert.ok(db.profiles.find((p) => p.id === "g1").terms_accepted_at);
  assert.equal(db.profiles.find((p) => p.id === "g1").cpf, "11144477735");
  const aceite = db.profiles.find((p) => p.id === "g1").terms_accepted_at;
  r = await api("POST", "/auth/complete-profile", { ...dados, birthDate: "1990-01-01", cpf: "529.982.247-25" }, "tok-g1");
  assert.equal(r.status, 409, "cadastro completo não reescreve CPF, nascimento nem aceite");
  assert.equal(db.profiles.find((p) => p.id === "g1").cpf, "11144477735");
  assert.equal(db.profiles.find((p) => p.id === "g1").terms_accepted_at, aceite);
  r = await api("GET", "/auth/me", null, "tok-g1");
  assert.equal(r.body.user.profileComplete, true);
  r = await api("POST", "/orders", { tableNumber: 1, items: [{ productId: P2, qty: 2 }], paymentMethod: "entrega" }, "tok-g1");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await api("GET", "/auth/me", null, "tok-admin-1");
  assert.equal(r.body.user.profileComplete, true, "equipe não precisa completar");
});

test("conta antiga sem CPF precisa completar antes de pedir", async () => {
  db.profiles.push({ id: "v1", email: "velho@teste.com", name: "Cliente Antigo", role: "cliente",
    phone: "11977776666", cpf: null, birth_date: "1990-01-01", terms_accepted_at: "2026-09-01T00:00:00Z" });
  db.users["tok-v1"] = { id: "v1", email: "velho@teste.com" };
  let r = await api("GET", "/auth/me", null, "tok-v1");
  assert.equal(r.body.user.profileComplete, false);
  r = await api("POST", "/orders", { tableNumber: 1, items: [{ productId: P2, qty: 2 }], paymentMethod: "entrega" }, "tok-v1");
  assert.equal(r.status, 403);
  assert.match(r.body.error, /CPF/);
});

test("relatórios do admin: período, números e só admin vê", async () => {
  const admin = staff("admin");
  const cozinha = staff("cozinha");
  assert.equal((await api("GET", "/reports/sales")).status, 401);
  assert.equal((await api("GET", "/reports/sales", null, cozinha)).status, 403);
  assert.equal((await api("GET", "/reports/sales?period=1ano", null, admin)).status, 400);

  const hoje = await api("GET", "/reports/sales", null, admin);
  assert.equal(hoje.status, 200);
  assert.equal(db.lastReportDays, 1, "sem período = hoje");
  assert.equal(hoje.body.revenue, 80);
  assert.equal(hoje.body.topProducts[0].qty, 6);
  assert.equal(hoje.body.byHour.length, 24);
  assert.equal(hoje.body.byHour[12].revenue, 80);

  await api("GET", "/reports/sales?period=7d", null, admin);
  assert.equal(db.lastReportDays, 7);
  const r30 = await api("GET", "/reports/sales?period=30d", null, admin);
  assert.equal(db.lastReportDays, 30);
  assert.equal(r30.body.period, "30d");
});

test("fale conosco grava a mensagem e só o admin lê e marca como respondida", async () => {
  const ok = { name: "Bruna Lima", contact: "(13) 98888-7777", reason: "Reservar mesa ou guarda-sol", message: "Quero reservar uma mesa para 6 no sábado." };
  const r = await api("POST", "/contact", ok);
  assert.equal(r.status, 201);
  assert.match(r.body.protocol, /^SF-\d{6}$/);
  assert.equal(db.contact_messages.length, 1);

  assert.equal((await api("POST", "/contact", { ...ok, contact: "abc" })).status, 400);
  assert.equal((await api("POST", "/contact", { ...ok, message: "curta" })).status, 400);
  assert.equal((await api("POST", "/contact", { ...ok, reason: "Outro" })).status, 400);

  const admin = staff("admin");
  assert.equal((await api("GET", "/contact")).status, 401);
  assert.equal((await api("GET", "/contact", null, staff("cozinha"))).status, 403);
  const lista = await api("GET", "/contact", null, admin);
  assert.equal(lista.status, 200);
  assert.equal(lista.body[0].protocol, r.body.protocol);
  assert.equal(lista.body[0].name, "Bruna Lima");

  const id = lista.body[0].id;
  const upd = await api("PATCH", "/contact/" + id + "/status", { status: "respondido" }, admin);
  assert.equal(upd.status, 200);
  assert.equal(upd.body.status, "respondido");
  assert.equal((await api("PATCH", "/contact/" + id + "/status", { status: "lido" }, admin)).status, 400);
});

test("admin responde o fale conosco: e-mail sai pela Resend, telefone fica como WhatsApp", async () => {
  const admin = staff("admin");
  const base = { reason: "Tirar dúvida sobre o cardápio", message: "Vocês têm opção sem glúten <b>hoje</b>?" };
  await api("POST", "/contact", { ...base, name: "Carla Souza", contact: "carla@email.com" }, null, "10.0.0.51");
  await api("POST", "/contact", { ...base, name: "Davi Reis", contact: "(13) 97777-6666" }, null, "10.0.0.52");
  const porEmail = db.contact_messages.find((m) => m.contact === "carla@email.com");
  const porFone = db.contact_messages.find((m) => m.name === "Davi Reis");
  const url = (m) => "/contact/" + m.id + "/reply";

  assert.equal((await api("POST", url(porEmail), { reply: "Temos sim!" })).status, 401);
  assert.equal((await api("POST", url(porEmail), { reply: "Temos sim!" }, staff("cozinha"))).status, 403);
  assert.equal((await api("POST", url(porEmail), { reply: " " }, admin)).status, 400);
  assert.equal((await api("POST", "/contact/nao-existe/reply", { reply: "Temos sim!" }, admin)).status, 404);

  // Sem chave da Resend ou com a Resend fora: não grava nada como respondido.
  emailOn = false;
  const semChave = await api("POST", url(porEmail), { reply: "Temos sim!" }, admin);
  assert.equal(semChave.status, 503);
  assert.equal(semChave.body.code, "email_not_configured");
  emailOn = true; emailFails = true;
  assert.equal((await api("POST", url(porEmail), { reply: "Temos sim!" }, admin)).status, 502);
  emailFails = false;
  assert.notEqual(porEmail.status, "respondido");
  assert.equal(porEmail.reply, undefined);
  assert.equal(sentEmails.length, 0);

  const ok = await api("POST", url(porEmail), { reply: "Temos sim!\nO pão sem glúten sai na hora." }, admin);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, "respondido");
  assert.equal(ok.body.replyChannel, "email");
  assert.equal(ok.body.reply, "Temos sim!\nO pão sem glúten sai na hora.");
  assert.ok(ok.body.repliedAt);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, "carla@email.com");
  assert.match(sentEmails[0].subject, /SF-\d{6}/);
  assert.match(sentEmails[0].html, /Olá, Carla!/);
  assert.match(sentEmails[0].html, /Temos sim!<br>O pão/);
  assert.match(sentEmails[0].html, /&lt;b&gt;hoje&lt;\/b&gt;/, "texto do cliente vai escapado no HTML");

  const fone = await api("POST", url(porFone), { reply: "Temos sim!" }, admin);
  assert.equal(fone.status, 200);
  assert.equal(fone.body.replyChannel, "whatsapp");
  assert.equal(fone.body.status, "respondido");
  assert.equal(sentEmails.length, 1, "telefone não gera e-mail");

  const lista = await api("GET", "/contact", null, admin);
  assert.equal(lista.body.find((m) => m.id === porEmail.id).reply, "Temos sim!\nO pão sem glúten sai na hora.");
});

test("perfil: edita dados, avisos, avatar pronto e foto; e-mail e CPF não mudam", async () => {
  assert.equal((await api("GET", "/auth/profile")).status, 401);
  const r = await api("GET", "/auth/profile", null, anaToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.user.name, "Ana Teste");
  assert.equal(r.body.cpf, "529.***.***-25", "CPF mascarado");
  assert.equal(r.body.phone, "11999999999");
  assert.equal(r.body.hasPassword, true);
  assert.equal(r.body.user.notifyReady, true);
  assert.equal(r.body.user.avatarUrl, null);

  assert.equal((await api("PATCH", "/auth/profile", {}, anaToken)).status, 400, "nada para salvar");
  assert.equal((await api("PATCH", "/auth/profile", { birthDate: "2015-01-01" }, anaToken)).status, 400, "18+");
  assert.equal((await api("PATCH", "/auth/profile", { avatarPreset: "dragao" }, anaToken)).status, 400);
  const salvo = await api("PATCH", "/auth/profile",
    { name: "Ana Souza", phone: "11 98888-7777", notifyReady: false, soundOn: false, avatarPreset: "coco",
      email: "outra@teste.com", cpf: "11144477735", role: "admin" }, anaToken);
  assert.equal(salvo.status, 200);
  assert.equal(salvo.body.user.name, "Ana Souza");
  assert.equal(salvo.body.user.avatarPreset, "coco");
  assert.equal(salvo.body.user.notifyReady, false);
  const prof = db.profiles.find((p) => p.email === ana.email);
  assert.equal(prof.phone, "11 98888-7777");
  assert.equal(prof.sound_on, false);
  assert.equal(prof.cpf, "52998224725", "CPF não muda pela tela de perfil");
  assert.equal(prof.role, "cliente", "papel não muda");
  assert.equal((await api("GET", "/auth/me", null, anaToken)).body.user.name, "Ana Souza");

  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 2)]);
  const enviar = (body, token) => fetch(base + "/auth/avatar", { method: "POST", body,
    headers: { "Content-Type": "image/jpeg", ...(token ? { Authorization: "Bearer " + token } : {}) } });
  assert.equal((await enviar(jpg)).status, 401);
  assert.equal((await enviar(Buffer.from("<svg onload=alert(1)>"), anaToken)).status, 400);
  const foto = await enviar(jpg, anaToken);
  assert.equal(foto.status, 201);
  const { user } = await foto.json();
  assert.match(user.avatarUrl, /^https:\/\/teste\.supabase\.co\/storage\/v1\/object\/public\/avatares\/[0-9a-f-]{36}\.jpg$/);
  assert.equal(user.avatarPreset, null, "foto enviada substitui o avatar pronto");
  const primeira = prof.avatar_path;
  assert.equal(uploads.at(-1).bucket, "avatares");

  await enviar(jpg, anaToken);
  assert.notEqual(prof.avatar_path, primeira);
  assert.deepEqual(removed.at(-1), { bucket: "avatares", path: primeira }, "foto antiga apagada");

  const segunda = prof.avatar_path;
  const tirar = await api("DELETE", "/auth/avatar", null, anaToken);
  assert.equal(tirar.status, 200);
  assert.equal(tirar.body.user.avatarUrl, null);
  assert.deepEqual(removed.at(-1), { bucket: "avatares", path: segunda });

  // Equipe também edita o próprio nome.
  const cozinha = staff("cozinha");
  assert.equal((await api("PATCH", "/auth/profile", { name: "Cozinha Central" }, cozinha)).status, 200);
});

test("trocar senha: confere a senha atual e recusa conta só do Google", async () => {
  const errada = await api("POST", "/auth/change-password", { currentPassword: "chute", newPassword: "nova-senha-1" }, anaToken, "10.9.0.1");
  assert.equal(errada.status, 400);
  assert.equal(errada.body.code, "wrong_password");
  assert.equal((await api("POST", "/auth/change-password", { currentPassword: ana.password, newPassword: "123" }, anaToken, "10.9.0.1")).status, 400);
  const ok = await api("POST", "/auth/change-password", { currentPassword: ana.password, newPassword: "nova-senha-1" }, anaToken, "10.9.0.1");
  assert.equal(ok.status, 200);
  assert.deepEqual(db.signOuts.at(-1), [anaToken, "others"], "os outros aparelhos saem (auditoria M3)");
  assert.equal((await api("POST", "/auth/login", { email: ana.email, password: ana.password })).status, 401, "senha velha não entra mais");
  const login = await api("POST", "/auth/login", { email: ana.email, password: "nova-senha-1" });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.name, "Ana Souza");
  assert.equal(login.body.user.notifyReady, false, "login já traz as preferências");
  anaToken = login.body.token;

  db.profiles.push({ id: "g-9", email: "gui@gmail.com", name: "Gui", role: "cliente", providers: ["google"] });
  db.users["tok-g-9"] = { id: "g-9", email: "gui@gmail.com" };
  assert.equal((await api("GET", "/auth/profile", null, "tok-g-9")).body.hasPassword, false);
  const google = await api("POST", "/auth/change-password", { currentPassword: "x", newPassword: "nova-senha-1" }, "tok-g-9", "10.9.0.2");
  assert.equal(google.body.code, "google_account");

  for (let i = 0; i < 4; i++) await api("POST", "/auth/change-password", { currentPassword: "chute", newPassword: "nova-senha-2" }, anaToken, "10.9.0.3");
  const r = await api("POST", "/auth/change-password", { currentPassword: "chute", newPassword: "nova-senha-2" }, anaToken, "10.9.0.3");
  assert.equal(r.status, 400);
  assert.equal((await api("POST", "/auth/change-password", { currentPassword: "chute", newPassword: "nova-senha-2" }, anaToken, "10.9.0.3")).status, 429, "limite de tentativas");
});

test("redefinir senha só aceita o token do link do e-mail", async () => {
  db.profiles.push({ id: "r-1", email: "rec@teste.com", name: "Rec", role: "cliente" });
  db.passwords["rec@teste.com"] = "senha-antiga-1";
  const jwt = (claims) => ["h", Buffer.from(JSON.stringify(claims)).toString("base64url"), "s"].join(".");
  const login = jwt({ sub: "r-1", amr: [{ method: "password", timestamp: 1 }] });
  const recovery = jwt({ sub: "r-1", amr: [{ method: "recovery", timestamp: 1 }] });
  db.users[login] = { id: "r-1", email: "rec@teste.com" };
  db.users[recovery] = { id: "r-1", email: "rec@teste.com" };
  const comLogin = await api("POST", "/auth/update-password", { accessToken: login, newPassword: "senha-nova-1" }, null, "10.9.2.1");
  assert.equal(comLogin.status, 401, "token de login comum não troca a senha");
  assert.equal(db.passwords["rec@teste.com"], "senha-antiga-1");
  const ok = await api("POST", "/auth/update-password", { accessToken: recovery, newPassword: "senha-nova-1" }, null, "10.9.2.1");
  assert.equal(ok.status, 200);
  assert.equal(db.passwords["rec@teste.com"], "senha-nova-1");
  assert.deepEqual(db.signOuts.at(-1), [recovery, "global"], "todas as sessões saem, inclusive a do link");
});

test("o único admin não exclui a própria conta (auditoria B7)", async () => {
  const token = staff("admin");
  const outros = db.profiles.filter((p) => p.role === "admin").slice(0, -1);
  db.profiles = db.profiles.filter((p) => !outros.includes(p));
  const r = await api("POST", "/auth/delete-account", { password: "x" }, token, "10.9.1.9");
  db.profiles.push(...outros);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "last_admin");
});

test("excluir conta apaga o acesso e mantém os pedidos sem dono", async () => {
  const antes = db.orders.filter((o) => o.customer_id === db.users[anaToken].id).length;
  assert.ok(antes > 0);
  const sem = await api("POST", "/auth/delete-account", {}, anaToken, "10.9.1.1");
  assert.equal(sem.body.code, "password_required", "conta com senha pede a senha");
  const errada = await api("POST", "/auth/delete-account", { password: "chute" }, anaToken, "10.9.1.1");
  assert.equal(errada.body.code, "wrong_password");
  assert.equal((await api("GET", "/auth/me", null, anaToken)).status, 200, "senha errada não apaga nada");
  // Pedido pago em andamento segura a exclusão (auditoria M11).
  const ana = db.users[anaToken];
  const abertos = db.orders.filter((o) => o.customer_id === ana.id && ["Na Fila", "Em Preparo", "Pronto"].includes(o.status) && o.payment_status === "approved");
  assert.ok(abertos.length > 0);
  const presa = await api("POST", "/auth/delete-account", { password: "nova-senha-1" }, anaToken, "10.9.1.1");
  assert.equal(presa.status, 409);
  assert.equal(presa.body.code, "open_paid_order");
  abertos.forEach((o) => (o.status = "Entregue"));
  db.contact_messages.push({ id: "cm-ana", contact: ana.email, name: "Ana", message: "oi", created_at: new Date().toISOString() });
  const r = await api("POST", "/auth/delete-account", { password: "nova-senha-1" }, anaToken, "10.9.1.1");
  assert.equal(r.status, 200);
  assert.ok(!db.contact_messages.some((m) => m.id === "cm-ana"), "mensagens do Fale conosco saem junto");
  const me = await api("GET", "/auth/me", null, anaToken);
  assert.equal(me.status, 401);
  assert.ok(db.orders.length >= antes, "pedidos continuam no histórico");
  assert.ok(db.orders.every((o) => o.customer_id !== "u1"));
});

test("admin envia foto do produto e ela aparece no cardápio", async () => {
  const admin = staff("admin");
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 1)]);
  const enviar = (body, token, type = "image/jpeg") =>
    fetch(base + "/products/images", { method: "POST", body,
      headers: { "Content-Type": type, ...(token ? { Authorization: "Bearer " + token } : {}) } });

  assert.equal((await enviar(jpg)).status, 401);
  assert.equal((await enviar(jpg, staff("cozinha"))).status, 403);
  const html = await enviar(Buffer.from("<html><script>alert(1)</script>"), admin, "image/jpeg");
  assert.equal(html.status, 400, "confere a assinatura, não o Content-Type");
  assert.equal((await enviar(Buffer.alloc(3 * 1024 * 1024, 0xff), admin)).status, 413);

  const r = await enviar(jpg, admin);
  assert.equal(r.status, 201);
  const { url } = await r.json();
  assert.match(url, /^https:\/\/teste\.supabase\.co\/storage\/v1\/object\/public\/produtos\/[0-9a-f-]+\.jpg$/);
  assert.equal(uploads.at(-1).bucket, "produtos");
  assert.equal(uploads.at(-1).opts.contentType, "image/jpeg");
  assert.ok(uploads.at(-1).body.equals(jpg));

  const produto = { name: "Batata Frita", category: "Lanches", price: 25 };
  // Auditoria M6: entrou pedido enquanto o admin editava: o estoque não volta ao valor velho.
  const saldo = db.products.find((p) => p.id === P1).stock_qty;
  const velho = await api("PUT", "/products/" + P1, { ...produto, stockQty: 50, stockQtyBase: saldo + 2 }, admin);
  assert.equal(velho.status, 409);
  assert.equal(velho.body.code, "stock_changed");
  assert.equal(db.products.find((p) => p.id === P1).stock_qty, saldo);
  assert.equal((await api("PUT", "/products/" + P1, { ...produto, stockQty: saldo, stockQtyBase: saldo }, admin)).status, 200);
  const fora = await api("PUT", "/products/" + P1, { ...produto, imageUrl: "https://site-qualquer.com/x.jpg" }, admin);
  assert.equal(fora.status, 400, "só aceita foto do nosso bucket");
  for (const truque of ["../avatares/x.jpg", "a/../../x.jpg", "x.html", "x.jpg?x=1", ""]) {
    const r = await api("PUT", "/products/" + P1, { ...produto, imageUrl: "https://teste.supabase.co/storage/v1/object/public/produtos/" + truque }, admin);
    assert.equal(r.status, 400, "caminho recusado: " + truque);
  }
  const antiga = "https://teste.supabase.co/storage/v1/object/public/produtos/cardapio/velha.jpg?v=123";
  assert.equal((await api("PUT", "/products/" + P1, { ...produto, imageUrl: antiga }, admin)).status, 200, "aceita foto antiga com ?v=");
  const ok = await api("PUT", "/products/" + P1, { ...produto, imageUrl: url }, admin);
  assert.equal(ok.status, 200);
  assert.deepEqual(removed.at(-1), { bucket: "produtos", path: "cardapio/velha.jpg" }, "trocar a foto apaga a antiga");
  assert.equal(ok.body.imageUrl, url);
  const semMexer = await api("PUT", "/products/" + P1, produto, admin);
  assert.equal(semMexer.body.imageUrl, url, "editar sem mandar imageUrl mantém a foto");
  const menu = await api("GET", "/products");
  assert.equal(menu.body.find((p) => p.id === P1).imageUrl, url);
  const tirar = await api("PUT", "/products/" + P1, { ...produto, imageUrl: null }, admin);
  assert.equal(tirar.body.imageUrl, null);
  assert.deepEqual(removed.at(-1), { bucket: "produtos", path: url.split("/produtos/")[1] }, "tirar a foto apaga do Storage");
});

test("admin exclui item: sem pedido apaga (e a foto), com pedido arquiva", async () => {
  const admin = staff("admin");
  const novo = await api("POST", "/products", { name: "Pastel", category: "Lanches", price: 12,
    imageUrl: "https://teste.supabase.co/storage/v1/object/public/produtos/pastel.jpg" }, admin);
  assert.equal(novo.status, 201);

  assert.equal((await api("DELETE", "/products/" + novo.body.id)).status, 401);
  assert.equal((await api("DELETE", "/products/" + novo.body.id, null, staff("cozinha"))).status, 403);

  const apagado = await api("DELETE", "/products/" + novo.body.id, null, admin);
  assert.equal(apagado.status, 200);
  assert.equal(apagado.body.action, "deleted");
  assert.ok(!db.products.some((p) => p.id === novo.body.id), "saiu do banco");
  assert.deepEqual(removed.at(-1), { bucket: "produtos", path: "pastel.jpg" }, "foto apagada do Storage");
  assert.equal((await api("DELETE", "/products/" + novo.body.id, null, admin)).status, 404);

  // P2 (Água de Coco) já foi pedido nos testes anteriores.
  assert.ok(db.order_items.some((i) => i.product_id === P2));
  const fotosAntes = removed.length;
  const arquivado = await api("DELETE", "/products/" + P2, null, admin);
  assert.equal(arquivado.body.action, "archived");
  assert.equal(removed.length, fotosAntes, "foto de produto arquivado fica");
  assert.ok(db.order_items.some((i) => i.product_id === P2), "histórico continua");
  const menu = await api("GET", "/products");
  assert.ok(!menu.body.some((p) => p.id === P2), "some do cardápio");
  assert.equal((await api("PUT", "/products/" + P2, { name: "Água", category: "Bebidas", price: 8 }, admin)).status, 404);
  assert.equal((await api("PATCH", "/products/" + P2 + "/sold-out", { soldOut: true }, admin)).status, 404);
  assert.equal((await api("DELETE", "/products/" + P2, null, admin)).status, 404);

  // A conta da Ana foi excluída num teste anterior: outra cliente, já completa.
  db.profiles.push({ id: "cli-2", email: "bia@teste.com", name: "Bia", role: "cliente", phone: "11988887777",
    cpf: "11144477735", birth_date: "2000-01-01", terms_accepted_at: new Date().toISOString() });
  db.users["tok-cli-2"] = { id: "cli-2", email: "bia@teste.com" };
  const pedido = await api("POST", "/orders", { tableNumber: 1, paymentMethod: "pix",
    items: [{ productId: P2, qty: 2 }] }, "tok-cli-2");
  assert.equal(pedido.status, 409, "carrinho antigo com item excluído não passa");
  assert.match(pedido.body.error, /saiu do cardápio/);
});

test("garçom: admin cadastra, garçom lança pedido na mesa, entrega e vê as métricas", async () => {
  const admin = staff("admin");
  const cozinha = staff("cozinha");
  Object.assign(db.kiosk_settings[0], { paused: false, day_closed: false, min_order_cents: 1000 });
  const P4 = "00000000-0000-4000-8000-000000000004";
  db.products.push({ id: P4, name: "Caipirinha", category: "Bebidas", price: 15, stock_qty: null, sold_out: false });

  // Só o admin cadastra garçom.
  const novo = { name: "Carlos Garçom", email: "Garcom@SunFood.com", password: "Sunfood@123" };
  assert.equal((await api("POST", "/waiters", novo, cozinha)).status, 403);
  const criado = await api("POST", "/waiters", novo, admin);
  assert.equal(criado.status, 201, JSON.stringify(criado.body));
  assert.equal(db.profiles.find((p) => p.id === criado.body.id).role, "garcom");
  assert.equal(criado.body.email, "garcom@sunfood.com", "e-mail em minúsculas");
  assert.equal((await api("POST", "/waiters", novo, admin)).status, 409, "e-mail repetido");
  const temGarcom = await api("GET", "/waiters/any", null, cozinha);
  assert.equal(temGarcom.status, 200);
  assert.equal(temGarcom.body.hasWaiters, true, "cozinha sabe que há garçom");

  const login = await api("POST", "/auth/login", { email: "garcom@sunfood.com", password: "Sunfood@123" });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.role, "garcom");
  const garcom = login.body.token;

  // Lança um pedido na mesa: sem cliente, pago na entrega, no nome do garçom.
  assert.equal((await api("POST", "/orders/manual", { tableNumber: 1, items: [{ productId: P4, qty: 2 }] }, "tok-cli-2")).status, 403);
  assert.equal((await api("POST", "/orders/manual", { tableNumber: 1, items: [{ productId: P4, qty: 0 }] }, garcom)).status, 400);
  const pouco = await api("POST", "/orders/manual", { tableNumber: 1, items: [{ productId: "00000000-0000-4000-8000-000000000002", qty: 1 }] }, garcom);
  assert.equal(pouco.status, 409, "mesmas regras do app (item fora do cardápio)");
  const pedido = await api("POST", "/orders/manual", { tableNumber: 1, note: "guarda-sol azul", items: [{ productId: P4, qty: 2 }] }, garcom);
  assert.equal(pedido.status, 201, JSON.stringify(pedido.body));
  assert.equal(pedido.body.paymentMethod, "entrega");
  assert.equal(pedido.body.userId, null);
  assert.equal(pedido.body.waiterId, criado.body.id);
  assert.equal(pedido.body.total, 30);

  // Garçom vê só pedidos em andamento e não mexe na cozinha.
  const lista = await api("GET", "/orders", null, garcom);
  assert.equal(lista.status, 200);
  assert.ok(lista.body.some((o) => o.id === pedido.body.id));
  assert.ok(lista.body.every((o) => ["Na Fila", "Em Preparo", "Pronto"].includes(o.status)));
  const id = pedido.body.id;
  assert.equal((await api("PATCH", `/orders/${id}/status`, { status: "Em Preparo" }, garcom)).status, 403);
  assert.equal((await api("PATCH", `/orders/${id}/status`, { status: "Em Preparo" }, cozinha)).status, 200);
  assert.equal((await api("PATCH", `/orders/${id}/status`, { status: "Entregue" }, garcom)).status, 422, "ainda não está pronto");
  assert.equal((await api("PATCH", `/orders/${id}/status`, { status: "Pronto" }, cozinha)).status, 200);
  assert.equal((await api("PATCH", `/orders/${id}/status`, { status: "Entregue", receivedWith: "cheque" }, garcom)).status, 400);
  const entregue = await api("PATCH", `/orders/${id}/status`, { status: "Entregue", receivedWith: "pix" }, garcom);
  assert.equal(entregue.status, 200);
  assert.equal(entregue.body.status, "Entregue");
  assert.equal(entregue.body.deliveredBy, criado.body.id, "grava quem entregou");
  assert.equal(entregue.body.receivedWith, "pix", "entregar já anota como recebeu");
  assert.equal(entregue.body.paymentStatus, "approved");

  // Recebe o pagamento na mesa.
  const recebido = await api("PATCH", `/orders/${id}/payment-received`, { receivedWith: "dinheiro" }, garcom);
  assert.equal(recebido.status, 200);
  assert.equal(recebido.body.receivedWith, "dinheiro");
  assert.equal(recebido.body.receivedBy, criado.body.id, "grava quem anotou o recebimento");
  // Outro garçom não desfaz o recebimento anotado por este; o admin pode.
  db.profiles.push({ id: "garcom-2", email: "garcom2@sunfood.com", name: "Outro", role: "garcom" });
  db.users["tok-garcom-2"] = { id: "garcom-2", email: "garcom2@sunfood.com" };
  const outro = "tok-garcom-2";
  assert.equal((await api("PATCH", `/orders/${id}/payment-received`, { receivedWith: null }, outro)).status, 403);
  db.profiles = db.profiles.filter((p) => p.id !== "garcom-2");
  // Depois do dia encerrado, o garçom não mexe mais no caixa.
  db.kiosk_settings[0].day_closed = true;
  assert.equal((await api("PATCH", `/orders/${id}/payment-received`, { receivedWith: "pix" }, garcom)).status, 409);
  db.kiosk_settings[0].day_closed = false;

  // Métricas: só do próprio garçom.
  assert.equal((await api("GET", "/waiter/metrics", null, admin)).status, 403);
  assert.equal((await api("GET", "/waiter/metrics?period=ontem", null, garcom)).status, 400);
  const m = await api("GET", "/waiter/metrics?period=7d", null, garcom);
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(m.body.period, "7d");
  assert.equal(m.body.delivered, 1);
  assert.equal(m.body.launched, 1);
  assert.equal(m.body.launchedTotal, 30);
  assert.equal(m.body.avgDeliverMin, 2.5);
  assert.equal(m.body.byDay.length, 7);

  // Admin vê a lista e desativa: o garçom não entra mais.
  const equipe = await api("GET", "/waiters", null, admin);
  assert.equal(equipe.status, 200);
  assert.deepEqual(equipe.body.map((w) => [w.email, w.active, w.deliveredToday]), [["garcom@sunfood.com", true, 1]]);
  assert.equal((await api("PATCH", "/waiters/" + admin.slice(4), { active: false }, admin)).status, 404, "só garçom");
  assert.equal((await api("PATCH", "/waiters/" + criado.body.id, { active: false }, admin)).status, 200);
  const bloqueado = await api("POST", "/auth/login", { email: "garcom@sunfood.com", password: "Sunfood@123" });
  assert.equal(bloqueado.status, 403);
  assert.match(bloqueado.body.error, /desativada/);
  // O token que ele já tinha também para de valer na hora (auditoria M4).
  const aberto = await api("GET", "/waiter/metrics?period=hoje", null, garcom);
  assert.equal(aberto.status, 401);
  assert.equal(aberto.body.code, "user_banned");
  assert.equal((await api("GET", "/waiters", null, admin)).body[0].active, false);
  assert.equal((await api("PATCH", "/waiters/" + criado.body.id, { active: true }, admin)).status, 200);
  assert.equal((await api("POST", "/auth/login", { email: "garcom@sunfood.com", password: "Sunfood@123" })).status, 200);

  // Admin abre a página do garçom: métricas e os pedidos dele.
  const wid = criado.body.id;
  assert.equal((await api("GET", `/waiters/${wid}/report`, null, garcom)).status, 403);
  assert.equal((await api("GET", `/waiters/${admin.slice(4)}/report`, null, admin)).status, 404, "só garçom");
  assert.equal((await api("GET", `/waiters/${wid}/report?period=ontem`, null, admin)).status, 400);
  const rel = await api("GET", `/waiters/${wid}/report?period=7d`, null, admin);
  assert.equal(rel.status, 200, JSON.stringify(rel.body));
  assert.equal(rel.body.waiter.email, "garcom@sunfood.com");
  assert.equal(rel.body.waiter.active, true);
  assert.deepEqual([rel.body.metrics.served, rel.body.metrics.servedTotal, rel.body.metrics.avgTicket], [1, 30, 30]);
  assert.equal(rel.body.metrics.delivered, 1);
  assert.equal(rel.body.orders.length, 1, "lançou e entregou o mesmo pedido: aparece uma vez");
  assert.deepEqual([rel.body.orders[0].id, rel.body.orders[0].launched, rel.body.orders[0].delivered], [id, true, true]);
  assert.deepEqual(rel.body.orders[0].items, [{ name: "Caipirinha", qty: 2 }]);

  // Admin exclui: a conta some, o pedido fica sem o vínculo.
  assert.equal((await api("DELETE", `/waiters/${wid}`, null, cozinha)).status, 403);
  assert.equal((await api("DELETE", `/waiters/${admin.slice(4)}`, null, admin)).status, 404, "não apaga quem não é garçom");
  const excluido = await api("DELETE", `/waiters/${wid}`, null, admin);
  assert.equal(excluido.status, 200, JSON.stringify(excluido.body));
  assert.equal((await api("GET", "/waiters", null, admin)).body.length, 0);
  assert.equal((await api("POST", "/auth/login", { email: "garcom@sunfood.com", password: "Sunfood@123" })).status, 401);
  const ficou = db.orders.find((o) => o.id === id);
  assert.deepEqual([ficou.status, ficou.waiter_id, ficou.delivered_by], ["Entregue", null, null]);
  assert.equal((await api("DELETE", `/waiters/${wid}`, null, admin)).status, 404);
});

test("admin cria, renomeia, reordena e exclui categorias; o cardápio acompanha", async () => {
  const admin = staff("admin");
  assert.equal((await api("POST", "/categories", { name: "Porções" })).status, 401);
  assert.equal((await api("POST", "/categories", { name: "Porções" }, staff("cozinha"))).status, 403);

  const nova = await api("POST", "/categories", { name: "  Porções ", color: "verde" }, admin);
  assert.equal(nova.status, 201, JSON.stringify(nova.body));
  assert.deepEqual(nova.body, { name: "Porções", color: "verde", position: 6 });
  assert.equal((await api("POST", "/categories", { name: "porções" }, admin)).status, 409, "nome repetido");
  assert.equal((await api("POST", "/categories", { name: "X" }, admin)).status, 400, "nome curto");
  assert.equal((await api("POST", "/categories", { name: "Doces", color: "roxo" }, admin)).status, 400, "cor fora da lista");

  const item = await api("POST", "/products", { name: "Isca de Peixe", category: "Porções", price: 30 }, admin);
  assert.equal(item.status, 201);
  const semCat = await api("POST", "/products", { name: "Fantasma", category: "Não existe", price: 5 }, admin);
  assert.equal(semCat.status, 400);
  assert.match(semCat.body.error, /categoria não existe/);

  const renomeada = await api("PUT", "/categories/" + encodeURIComponent("Porções"), { name: "Petiscos do Mar" }, admin);
  assert.equal(renomeada.status, 200);
  assert.equal(renomeada.body.color, "verde", "renomear sem mandar cor mantém a cor");
  let menu = await api("GET", "/products");
  assert.equal(menu.body.find((p) => p.id === item.body.id).category, "Petiscos do Mar", "itens vão junto");
  assert.equal((await api("PUT", "/categories/Nada", { name: "Outra" }, admin)).status, 404);
  assert.equal((await api("PUT", "/categories/Bebidas", { name: "pratos" }, admin)).status, 409);

  const cats = (await api("GET", "/categories")).body.map((c) => c.name);
  assert.equal((await api("POST", "/categories/reorder", { names: cats.slice(1) }, admin)).status, 409, "lista incompleta");
  const invertida = [...cats].reverse();
  assert.equal((await api("POST", "/categories/reorder", { names: invertida }, admin)).status, 200);
  const ordenada = [...db.categories].sort((a, b) => a.position - b.position).map((c) => c.name);
  assert.deepEqual(ordenada, invertida);

  const emUso = await api("DELETE", "/categories/" + encodeURIComponent("Petiscos do Mar"), null, admin);
  assert.equal(emUso.status, 409);
  assert.match(emUso.body.error, /ainda tem itens/);
  await api("DELETE", "/products/" + item.body.id, null, admin);
  assert.equal((await api("DELETE", "/categories/" + encodeURIComponent("Petiscos do Mar"), null, admin)).status, 200);
  assert.ok(!(await api("GET", "/categories")).body.some((c) => c.name === "Petiscos do Mar"));
  assert.equal((await api("DELETE", "/categories/Nada", null, admin)).status, 404);

  const todas = db.categories;
  db.categories = [todas[0]];
  const ultima = await api("DELETE", "/categories/" + encodeURIComponent(todas[0].name), null, admin);
  db.categories = todas;
  assert.equal(ultima.status, 409);
  assert.match(ultima.body.error, /pelo menos uma categoria/);
});

test("sala de aula no mesmo Wi-Fi: o limite do PIX conta por conta, não por IP", async () => {
  const pedidoQueNaoExiste = "00000000-0000-4000-8000-0000000000ff";
  const turma = Array.from({ length: 20 }, (_, i) => {
    const id = "aluno-" + i;
    db.profiles.push({ id, email: id + "@teste.com", name: "Aluno " + i, role: "cliente" });
    db.users["tok-" + id] = { id, email: id + "@teste.com" };
    return "tok-" + id;
  });
  // 20 pessoas no mesmo IP: nenhuma é barrada pelo limite (o pedido não existe, então 404).
  for (const tok of turma) {
    const r = await api("POST", `/payments/pix/${pedidoQueNaoExiste}`, {}, tok, "10.9.9.9");
    assert.notEqual(r.status, 429, "aluno barrado pelo limite de outra pessoa");
  }
  // A mesma conta insistindo continua parando no 16º.
  let last;
  for (let i = 0; i < 15; i++) last = await api("POST", `/payments/pix/${pedidoQueNaoExiste}`, {}, turma[0], "10.9.9.9");
  assert.equal(last.status, 429);
  db.profiles.splice(db.profiles.findIndex((p) => p.id === "aluno-0"), 20);
});
