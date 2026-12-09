(function(){
'use strict';
const {
  useState,
  useEffect,
  useCallback,
  useRef
} = React;

// ============================================================
//  CONFIG — your Supabase project
// ============================================================
const SUPABASE_URL = "https://cleeaaqyhmevacsfjawi.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNsZWVhYXF5aG1ldmFjc2ZqYXdpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM1OTk4MjYsImV4cCI6MjA5OTE3NTgyNn0.iOVxSvzVrby5WJmlcnEne__l5mxpbC45MU2GtNJrYtc";
const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ---- Apple Pay webhook (Phase 4) ----
// Derived from the project URL rather than written out again, so there is
// one place a project reference can be wrong.
const WEBHOOK_URL = SUPABASE_URL + "/functions/v1/apple-pay-webhook";
// What the Shortcut should POST. Shown on the setup screen verbatim: Apple
// documents no field contract for the Transaction trigger, so the parser
// accepts several names for each field and this is the shape it reads best.
const APPLE_PAY_BODY_EXAMPLE = [
  "{",
  '  "amount": "12.50",',
  '  "currency": "EUR",',
  '  "card": "Wise Card",',
  '  "merchant": "Shortcut Input"',
  "}"
].join("\n");

// ---- Inbound email import ----
// The public half of each user's forwarding address. Not a secret: it is the
// domain whose MX record points at the inbound provider. The per-user token is
// issued server-side and is the only thing that identifies a user.
// Set this to the subdomain you configured, e.g. "inbound.ourspending.app".

// ---- i18n helpers (dictionaries live in i18n.js) ----
const t = (k, v) => window.I18N.t(k, v);
const monthName = m => window.I18N.months()[m];
const numLocale = () => window.I18N.lang === "es" ? "es-CO" : "en-US";
// Household-scoped registries. Populated by Dashboard once the household's
// configuration is loaded; until then the built-in defaults apply, which is
// exactly the pre-multi-household behaviour.
let CAT_REGISTRY = null;
const setCatRegistry = r => {
  CAT_REGISTRY = r;
};
// Resolves any category id, including custom and deactivated ones, so
// historical expenses always stay readable.
const builtinEntry = c => ({
  id: c.id,
  icon: c.icon,
  defaultIcon: c.icon,
  label: null,
  custom: false,
  active: true,
  rowId: null,
  overridden: false
});
const catEntry = id => {
  if (CAT_REGISTRY && CAT_REGISTRY.byId[id]) return CAT_REGISTRY.byId[id];
  const b = BUILTIN_CATEGORIES.find(c => c.id === id);
  return b ? builtinEntry(b) : null;
};
const catLabel = c => {
  const id = c && c.id ? c.id : c;
  const e = catEntry(id);
  if (!e) return String(id);
  // A household-specific name (rename or custom category) wins; built-ins
  // without an override fall back to the translated default.
  if (e.label) return e.label;
  return t("cat_" + id);
};
// Categories offered for new expenses: active ones only.
const activeCategories = () => CAT_REGISTRY ? CAT_REGISTRY.active : BUILTIN_CATEGORIES.map(builtinEntry);
// Budgets keep showing any category that still has a budget configured, even
// after it was deactivated, so nothing silently disappears.
const budgetCategories = budgets => {
  const list = activeCategories().slice();
  const seen = new Set(list.map(c => c.id));
  Object.keys(budgets || {}).forEach(id => {
    if (!seen.has(id)) {
      const e = catEntry(id);
      if (e) list.push(e);
    }
  });
  return list;
};
const isKnownCategory = id => !!catEntry(id);

// ============================================================
//  CONSTANTS
// ============================================================
const BUILTIN_CATEGORIES = [{
  id: "groceries",
  label: "Groceries",
  icon: "🛒"
}, {
  id: "snacks",
  label: "Snacks & drinks",
  icon: "🥤"
}, {
  id: "dining",
  label: "Dining out",
  icon: "🍽️"
}, {
  id: "household",
  label: "Household",
  icon: "🧺"
}, {
  id: "rent",
  label: "Rent & fixed",
  icon: "🏠"
}, {
  id: "transport",
  label: "Transport",
  icon: "🚌"
}, {
  id: "travel",
  label: "Travel",
  icon: "✈️"
}, {
  id: "health",
  label: "Health & fitness",
  icon: "💪"
}, {
  id: "subscriptions",
  label: "Subscriptions",
  icon: "📱"
}, {
  id: "clothing",
  label: "Clothing",
  icon: "👕"
}, {
  id: "entertainment",
  label: "Entertainment",
  icon: "🎬"
}, {
  id: "gifts",
  label: "Gifts",
  icon: "🎁"
}, {
  id: "personalcare",
  label: "Personal care",
  icon: "💅"
}, {
  id: "other",
  label: "Other",
  icon: "📦"
}];
// The currency registry, loaded from the `currencies` table on startup (see
// loadAll). The literals below are only what the first paint uses before that
// query returns, and they match the seeded rows exactly -- so a slow network
// shows the same three currencies rather than an empty picker.
//
// Everything that used to hard-code EUR/USD/COP now reads these: the picker,
// the symbols, fmt() and ceilCur(). Adding a currency is a row in the table,
// which is what Phase 1 promised.
let CURRENCY_REGISTRY = [{
  code: "EUR", name: "Euro", decimals: 2, round_up_to: 0.01, symbol: "\u20ac", sort_order: 10, active: true
}, {
  code: "USD", name: "US dollar", decimals: 2, round_up_to: 0.01, symbol: "$", sort_order: 20, active: true
}, {
  code: "COP", name: "Colombian peso", decimals: 0, round_up_to: 1, symbol: "COP", sort_order: 30, active: true
}];
let CURRENCIES = ["EUR", "USD", "COP"];
const applyCurrencyRegistry = rows => {
  if (!Array.isArray(rows) || !rows.length) return;
  CURRENCY_REGISTRY = rows;
  CURRENCIES = window.Accounts.currencyOptions(rows);
};
// Kept so the few places that render a bare symbol keep working; it is now
// derived from the registry rather than being a second list to maintain.
const SYMBOL = new Proxy({}, {
  get: (_t, code) => {
    const c = window.Accounts.currencyOf(String(code), CURRENCY_REGISTRY);
    return (c && c.symbol) || String(code);
  }
});

// ============================================================
//  CONFIGURABLE PERSON/SHARED COLORS
// ============================================================
// The app's original hardcoded defaults (same hues as the --blue/--ochre/
// --green CSS tokens) - kept as the fallback so an existing household sees
// NO visual change until it deliberately picks a color in Settings.
const DEFAULT_COLORS = {
  shared: "#1F6B4E",
  p0: "#33608D",
  p1: "#A6641C"
};
// A curated, readable-with-white-text palette for the Settings color picker
// - deliberately not a free-form input, so every choice stays legible
// (incl. in dark mode, where labels/badges still render white-on-color)
// and visually consistent with the rest of the app.
const COLOR_PALETTE = ["#33608D", "#1F6B4E", "#A6641C", "#0E7490", "#4338CA", "#8E4585", "#BE185D", "#B91C1C", "#C2410C", "#92400E", "#15803D", "#525252"];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
/** True only for a well-formed 6-digit hex color - anything else (null, "", "orange") is rejected rather than trusted. */
const isValidColor = v => typeof v === "string" && HEX_COLOR_RE.test(v);
/**
 * Resolves the three colors the app actually uses (shared, person 0, person
 * 1) from persisted household/member rows, falling back to the original
 * defaults for anything missing/invalid - existing households (or a
 * database that hasn't run the color-columns upgrade yet) render exactly as
 * before.
 */
function resolveColors(household, members) {
  const p0 = (members || []).find(m => m.slot === 0);
  const p1 = (members || []).find(m => m.slot === 1);
  return {
    shared: isValidColor(household && household.shared_color) ? household.shared_color : DEFAULT_COLORS.shared,
    p0: isValidColor(p0 && p0.color) ? p0.color : DEFAULT_COLORS.p0,
    p1: isValidColor(p1 && p1.color) ? p1.color : DEFAULT_COLORS.p1
  };
}
/** The single place that maps a "kind" ("shared"/"p0"/"p1" - the same tag expenses AND calendar events use) to its configured color, so a color chosen in Settings has one consistent meaning everywhere it's used. */
const colorForKind = (kind, colors) => kind === "p0" ? colors.p0 : kind === "p1" ? colors.p1 : colors.shared;
const perEur = (cur, r) => cur === "EUR" ? 1 : cur === "USD" ? r.usdPerEur : r.copPerEur;
const toEUR = (a, cur, r) => a / perEur(cur, r);
const fromEUR = (a, cur, r) => a * perEur(cur, r);
// Converted amounts always round UP, to the currency's OWN precision -- whole
// pesos for COP, whole cents for EUR/USD. That rule has not changed; where it
// comes from has. Both now read the registry instead of branching on "COP",
// so a new currency rounds and formats correctly with no code change.
// tests/accounts.test.js pins the behaviour as identical for EUR/USD/COP.
const ceilCur = (v, cur) => window.Accounts.ceilCur(v, cur, CURRENCY_REGISTRY);
const fmt = (n, cur) => window.Accounts.formatMoney(n || 0, cur, CURRENCY_REGISTRY, numLocale());
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const catById = id => catEntry(id) || BUILTIN_CATEGORIES[BUILTIN_CATEGORIES.length - 1];

// Merchant normalization for learned household categorisation rules.
//
// Mirrors normalizeMerchant() in
// supabase/functions/_shared/merchant-categorization.ts EXACTLY -- this repo
// has no build step to share code between the Deno backend and this classic
// script, so the two are kept in sync by hand, the same way perEur()/fmt()
// already are. If you change one, change the other: a rule taught here must
// normalize to the SAME value the import pipeline looks up, or it silently
// never matches.
const MERCHANT_STRIP_PREFIXES = ["sq", "tst", "sp", "paypal", "www"];
const MERCHANT_STRIP_SUFFIXES = [
  "bv", "inc", "llc", "ltd", "sa", "nv", "gmbh", "corp", "co", "com",
  "colombia", "netherlands", "nederland", "usa", "us", "uk", "eu",
];
const normalizeMerchantForRule = raw => {
  const display = String(raw ?? "").trim();
  if (!display) return { normalized: "", display: "" };
  let s = display.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  s = s.split("*")[0];
  s = s.replace(/[^a-z0-9\s]+/g, " ");
  const words = s.split(/\s+/).filter(Boolean);
  while (words.length > 1 && MERCHANT_STRIP_PREFIXES.includes(words[0])) words.shift();
  while (words.length > 1 && MERCHANT_STRIP_SUFFIXES.includes(words[words.length - 1])) words.pop();
  return { normalized: words.join(" ").trim(), display };
};
const GENERIC_MERCHANT_NAMES = new Set(["imported transaction", "transaction", "payment", "purchase", "unknown"]);
const isGenericMerchantName = normalized => !normalized || normalized.length < 3 || GENERIC_MERCHANT_NAMES.has(normalized);

// Downscale a receipt photo to a small JPEG and return raw base64 (no data: prefix).
const resizeReceiptImage = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1568;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.85).split(",")[1]);
    };
    img.onerror = () => reject(new Error(t("photo_read_error")));
    img.src = reader.result;
  };
  reader.onerror = () => reject(new Error(t("file_read_error")));
  reader.readAsDataURL(file);
});
const withTimeout = (promise, ms, message) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);
const timeAgo = iso => {
  if (!iso) return t("never");
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return t("just_now");
  if (mins < 60) return t("min_ago", {
    n: mins
  });
  const h = Math.floor(mins / 60);
  if (h < 24) return t("h_ago", {
    n: h
  });
  return t("d_ago", {
    n: Math.floor(h / 24)
  });
};
const ratesAreStale = r => !r.updatedAt || Date.now() - new Date(r.updatedAt).getTime() > 6 * 3600 * 1000;

// ============================================================
//  LIVE RATES (via Claude API + web search)
// ============================================================
// Live mid-market rates via a keyless public API (ExchangeRate-API open endpoint).
// It uses central-bank reference rates (same basis Wise uses) and includes COP.
async function fetchLiveRates() {
  // Primary source: open.er-api.com — no key, includes COP
  const res = await fetch("https://open.er-api.com/v6/latest/EUR");
  if (!res.ok) throw new Error("Rate API HTTP " + res.status);
  const data = await res.json();
  if (data.result !== "success" || !data.rates) throw new Error("Rate API error");
  const usd = Number(data.rates.USD);
  const cop = Number(data.rates.COP);
  if (!(usd > 0.7 && usd < 2)) throw new Error("USD implausible");
  if (!(cop > 2500 && cop < 9000)) throw new Error("COP implausible");
  return {
    usdPerEur: usd,
    copPerEur: cop,
    updatedAt: new Date().toISOString()
  };
}
const RATES_ENABLED = true;

// ============================================================
//  ROOT
// ============================================================
function App() {
  const [session, setSession] = useState(null);
  const [booting, setBooting] = useState(true);
  useEffect(() => {
    db.auth.getSession().then(({
      data
    }) => {
      setSession(data.session);
      setBooting(false);
    });
    const {
      data: sub
    } = db.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);
  if (booting) return /*#__PURE__*/React.createElement("div", {
    style: {
      padding: 60,
      textAlign: "center",
      color: "var(--muted)"
    }
  }, t("loading"));
  if (!session) return /*#__PURE__*/React.createElement(Auth, null);
  return /*#__PURE__*/React.createElement(Home, {
    session: session
  });
}

// ============================================================
//  AUTH
// ============================================================
function Auth() {
  const [mode, setMode] = useState("signin"); // signin | signup
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);
  const submit = async () => {
    setErr(null);
    setMsg(null);
    setBusy(true);
    try {
      if (mode === "signup") {
        if (!name.trim()) throw new Error(t("enter_your_name"));
        const {
          data,
          error
        } = await db.auth.signUp({
          email: email.trim(),
          password: pw,
          options: {
            data: {
              display_name: name.trim()
            }
          }
        });
        if (error) throw error;
        // Metadata is the source of truth; localStorage is a same-device fallback.
        try {
          localStorage.setItem("pending_name", name.trim());
        } catch (e2) {/* private mode */}
        if (!data.session) {
          setMsg(t("account_created"));
          setMode("signin");
        }
      } else {
        const {
          error
        } = await db.auth.signInWithPassword({
          email: email.trim(),
          password: pw
        });
        if (error) throw error;
      }
    } catch (e) {
      setErr(e.message || t("something_wrong"));
    } finally {
      setBusy(false);
    }
  };
  return /*#__PURE__*/React.createElement("div", {
    style: S.authWrap
  }, /*#__PURE__*/React.createElement("img", {
    className: "auth-photo",
    src: "assets/couple-beach.png",
    alt: ""
  }), /*#__PURE__*/React.createElement("div", {
    style: S.authCard
  }, /*#__PURE__*/React.createElement("div", {
    style: S.brandBig
  }, /*#__PURE__*/React.createElement("span", {
    style: S.brandMark
  }), " Our", /*#__PURE__*/React.createElement("b", {
    style: {
      color: "var(--green)"
    }
  }, "Spending")), /*#__PURE__*/React.createElement("p", {
    style: {
      color: "var(--muted)",
      fontSize: 14,
      marginTop: 0
    }
  }, t("tagline")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(mode === "signin" ? S.segOn : {})
    },
    onClick: () => setMode("signin")
  }, t("sign_in")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(mode === "signup" ? S.segOn : {})
    },
    onClick: () => setMode("signup")
  }, t("sign_up"))), mode === "signup" && /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("your_name")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    value: name,
    onChange: e => setName(e.target.value),
    placeholder: t("name_ph")
  })), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("email")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    type: "email",
    value: email,
    onChange: e => setEmail(e.target.value),
    placeholder: "you@email.com"
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("password")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    type: "password",
    value: pw,
    onChange: e => setPw(e.target.value),
    placeholder: "••••••••"
  }), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), msg && /*#__PURE__*/React.createElement("div", {
    style: S.okBox
  }, msg), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: submit
  }, busy ? t("please_wait") : mode === "signin" ? t("sign_in") : t("create_account"))), /*#__PURE__*/React.createElement("img", {
    className: "auth-photo",
    src: "assets/couple-mountain.png",
    alt: ""
  }));
}

// ============================================================
//  HOME (after login) — loads profile, then household
// ============================================================
function Home({
  session
}) {
  const user = session.user;
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState(null);
  const loadProfile = useCallback(async () => {
    setLoading(true);
    setErr(null);
    // ensure a profile row exists
    let {
      data: prof
    } = await db.from("profiles").select("*").eq("id", user.id).maybeSingle();
    if (!prof) {
      let stored = null;
      try {
        stored = localStorage.getItem("pending_name");
      } catch (e2) {/* private mode */}
      const meta = user.user_metadata || {};
      const pendingName = (meta.display_name || meta.full_name || meta.name || stored || (user.email ? user.email.split("@")[0] : "") || "").trim() || t("member_one");
      const {
        data: created,
        error
      } = await db.from("profiles").insert({
        id: user.id,
        display_name: pendingName
      }).select().single();
      if (error) {
        setErr(error.message);
        setLoading(false);
        return;
      }
      try {
        localStorage.removeItem("pending_name");
      } catch (e2) {/* private mode */}
      prof = created;
    }
    setProfile(prof);
    setLoading(false);
  }, [user]);
  useEffect(() => {
    loadProfile();
  }, [loadProfile]);
  if (loading) return /*#__PURE__*/React.createElement("div", {
    style: {
      padding: 60,
      textAlign: "center",
      color: "var(--muted)"
    }
  }, t("loading_profile"));
  if (err) return /*#__PURE__*/React.createElement("div", {
    style: {
      padding: 40,
      color: "var(--danger)"
    }
  }, "Error: ", err, " ", /*#__PURE__*/React.createElement("button", {
    onClick: loadProfile
  }, t("retry")));
  if (!profile.household_id) return /*#__PURE__*/React.createElement(NoHousehold, {
    user: user,
    profile: profile,
    lang: window.I18N.lang,
    onSetLang: l => {
      window.I18N.set(l);
      loadProfile();
    },
    themeMode: window.THEME.mode,
    onSetTheme: m => {
      window.THEME.set(m);
      loadProfile();
    },
    onReload: loadProfile,
    onSignOut: () => db.auth.signOut()
  });
  return /*#__PURE__*/React.createElement(Dashboard, {
    user: user,
    profile: profile,
    reloadProfile: loadProfile
  });
}

// ============================================================
//  ONBOARD — create or join a household
// ============================================================
// Maps the database guards raised by create_household / join_household onto
// translated messages, with a readable fallback for anything unexpected.
function householdError(e) {
  const raw = (e && (e.message || e.hint || "")) + "";
  if (raw.includes("already_in_household")) return t("err_already_household");
  if (raw.includes("invalid_code")) return t("no_household_code");
  if (raw.includes("household_full")) return t("err_household_full");
  if (raw.includes("not_authenticated")) return t("err_not_authenticated");
  if (raw.includes("Failed to fetch") || raw.includes("NetworkError")) return t("err_network");
  return raw || t("something_wrong");
}
function Onboard({
  user,
  profile,
  onDone,
  onSkip,
  embedded
}) {
  const [tab, setTab] = useState("create"); // create | join
  const [hhName, setHhName] = useState("Our household");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const create = async () => {
    setBusy(true);
    setErr(null);
    try {
      const {
        error
      } = await db.rpc("create_household", {
        p_name: hhName.trim()
      });
      if (error) throw error;
      onDone();
    } catch (e) {
      setErr(householdError(e));
    } finally {
      setBusy(false);
    }
  };
  const join = async () => {
    setBusy(true);
    setErr(null);
    try {
      const {
        error
      } = await db.rpc("join_household", {
        p_code: code.trim()
      });
      if (error) throw error;
      onDone();
    } catch (e) {
      setErr(householdError(e));
    } finally {
      setBusy(false);
    }
  };
  return /*#__PURE__*/React.createElement("div", {
    style: S.authWrap
  }, /*#__PURE__*/React.createElement("div", {
    style: S.authCard
  }, /*#__PURE__*/React.createElement("div", {
    style: S.brandBig
  }, /*#__PURE__*/React.createElement("span", {
    style: S.brandMark
  }), " " + t("set_up")), /*#__PURE__*/React.createElement("p", {
    style: {
      color: "var(--muted)",
      fontSize: 14,
      marginTop: 0
    }
  }, t("onboard_hint")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(tab === "create" ? S.segOn : {})
    },
    onClick: () => setTab("create")
  }, t("create")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(tab === "join" ? S.segOn : {})
    },
    onClick: () => setTab("join")
  }, t("join"))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("welcome_name", {
    name: profile && profile.display_name || ""
  })), tab === "create" ? /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("household_name")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    value: hhName,
    onChange: e => setHhName(e.target.value)
  }), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: create
  }, busy ? t("creating") : t("create_household"))) : /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("invite_code")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    value: code,
    onChange: e => setCode(e.target.value),
    placeholder: t("code_ph")
  }), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: join
  }, busy ? t("joining") : t("join_household"))), onSkip && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 10
    },
    onClick: onSkip
  }, t("do_this_later"))));
}

// ============================================================
//  DASHBOARD
// ============================================================
function Dashboard({
  user,
  profile,
  reloadProfile
}) {
  const [household, setHousehold] = useState(null);
  const [expenses, setExpenses] = useState([]);
  const [budgets, setBudgets] = useState({});
  const [members, setMembers] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [cards, setCards] = useState([]);
  const [rateMap, setRateMap] = useState({});
  const [tab, setTab] = useState("overview");
  // Start in the user's saved preference so the UI never flashes EUR first.
  const [displayCur, setDisplayCur] = useState(() => CURRENCIES.includes(profile.preferred_currency) ? profile.preferred_currency : "EUR");
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return {
      y: d.getFullYear(),
      m: d.getMonth()
    };
  });
  const [rangeMode, setRangeMode] = useState(false);
  const [range, setRange] = useState(() => ({
    from: todayStr(),
    to: todayStr()
  }));
  const [editingExpense, setEditingExpense] = useState(null);
  const [lang, setLangState] = useState(window.I18N.lang);
  const changeLang = l => {
    window.I18N.set(l);
    setLangState(l);
  };
  const prefCurRef = useRef(profile.preferred_currency);
  useEffect(() => {
    if (profile.preferred_currency !== prefCurRef.current) {
      prefCurRef.current = profile.preferred_currency;
      if (CURRENCIES.includes(profile.preferred_currency)) setDisplayCur(profile.preferred_currency);
    }
  }, [profile.preferred_currency]);
  const [themeMode, setThemeModeState] = useState(window.THEME.mode);
  const changeTheme = m => {
    window.THEME.set(m);
    setThemeModeState(m);
  };
  const [toast, setToast] = useState(null);
  const [ratesLoading, setRatesLoading] = useState(false);
  const hhId = profile.household_id;
  const showToast = m => {
    setToast(m);
    setTimeout(() => setToast(null), 2400);
  };
  const rates = household ? {
    usdPerEur: Number(household.usd_per_eur),
    copPerEur: Number(household.cop_per_eur),
    updatedAt: household.rates_updated_at
  } : {
    usdPerEur: 1.08,
    copPerEur: 4600,
    updatedAt: null
  };

  // Member names come from the household's profiles, keyed by slot.
  // Identity is never inferred from a display name.
  const people = [t("member_one"), t("member_two")];
  members.forEach(m => {
    if ((m.slot === 0 || m.slot === 1) && m.display_name) people[m.slot] = m.display_name;
  });
  const [catRows, setCatRows] = useState([]);
  const loadCategories = useCallback(async () => {
    const {
      data,
      error
    } = await db.from("household_categories").select("*").eq("household_id", hhId).order("sort_order");
    // A missing table or an empty result both mean "all built-ins active",
    // which is the pre-migration behaviour.
    if (!error && data) setCatRows(data);
  }, [hhId]);
  useEffect(() => {
    loadCategories();
  }, [loadCategories]);
  const colors = resolveColors(household, members);
  const loadAll = useCallback(async () => {
    const [{
      data: hh
    }, {
      data: exp
    }, {
      data: bud
    }, {
      data: mem,
      error: memErr
    }] = await Promise.all([db.from("households").select("*").eq("id", hhId).single(), db.from("expenses").select("*").eq("household_id", hhId).order("spent_on", {
      ascending: false
    }), db.from("budgets").select("*").eq("household_id", hhId), db.from("profiles").select("id, display_name, slot, color").eq("household_id", hhId)]);
    if (hh) setHousehold(hh);
    if (exp) setExpenses(exp);
    if (bud) {
      const b = {};
      bud.forEach(r => b[r.category] = Number(r.monthly_eur));
      setBudgets(b);
    }
    if (mem) setMembers(mem);
    else if (memErr) showToast(t("load_failed") + memErr.message);

    // Currency registry, accounts and cards. Loaded SEPARATELY from the
    // Promise.all above and with their errors swallowed on purpose: on a
    // project where 20261209120000/20261209140000 have not been applied these
    // tables do not exist, and PostgREST fails the whole request for an
    // unknown relation. Folding them into the batch above would take the
    // dashboard down with them. Same reasoning as householdTimezone
    // server-side: a missing migration should cost a feature, not the app.
    const [{
      data: curs
    }, {
      data: accts
    }, {
      data: crds
    }, {
      data: hrates
    }] = await Promise.all([db.from("currencies").select("*").eq("active", true), db.from("accounts").select("*").eq("household_id", hhId), db.from("account_cards").select("*"), db.from("household_rates").select("currency, per_eur").eq("household_id", hhId)]);
    applyCurrencyRegistry(curs);
    setAccounts(accts || []);
    setCards(crds || []);
    // The open-ended rate map. Used only where a NEW amount has to be
    // converted (creating a transaction from the review queue); every
    // existing expense keeps the rate_used it was written with, and nothing
    // here recomputes one.
    const map = {};
    (hrates || []).forEach(r => {
      const v = Number(r.per_eur);
      if (isFinite(v) && v > 0) map[String(r.currency).toUpperCase()] = v;
    });
    setRateMap(map);
  }, [hhId]);
  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // realtime subscriptions
  useEffect(() => {
    const ch = db.channel("hh-" + hhId).on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "expenses",
      filter: `household_id=eq.${hhId}`
    }, loadAll).on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "budgets",
      filter: `household_id=eq.${hhId}`
    }, loadAll).on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "households",
      filter: `id=eq.${hhId}`
    }, loadAll)
    // accounts and account_cards. No filter on account_cards: it has no
    // household_id of its own (its policy follows the account), and a
    // filter on a column that does not exist would silently never match.
    // RLS still keeps another household's rows out of the stream.
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "accounts",
      filter: `household_id=eq.${hhId}`
    }, loadAll).on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "account_cards"
    }, loadAll).subscribe();
    return () => db.removeChannel(ch);
  }, [hhId, loadAll]);

  // auto-refresh rates on open if stale
  useEffect(() => {
    if (household && ratesAreStale(rates) && RATES_ENABLED) updateRates(true);
  }, [household]);
  // Publish the household's categories + colours to the module-level registries
  // so every component (including historical rows) resolves them consistently.
  const categories = (() => {
    const byId = {};
    const active = [];
    const all = [];
    const configured = {};
    catRows.forEach(r => configured[r.category_key] = r);
    BUILTIN_CATEGORIES.forEach(c => {
      const row = configured[c.id];
      // No row at all == the untouched default. A row exists only where this
      // household deviates: renamed, re-iconed or switched off.
      const entry = {
        id: c.id,
        icon: row && row.icon || c.icon,
        defaultIcon: c.icon,
        label: row && row.label || null,
        custom: false,
        active: row ? row.active : true,
        rowId: row ? row.id : null,
        overridden: !!(row && (row.label || row.icon))
      };
      byId[c.id] = entry;
      all.push(entry);
      if (entry.active) active.push(entry);
    });
    catRows.filter(r => r.is_custom).forEach(r => {
      const entry = {
        id: r.category_key,
        label: r.label,
        icon: r.icon || "🏷️",
        defaultIcon: r.icon || "🏷️",
        custom: true,
        active: r.active && !r.archived_at,
        rowId: r.id,
        overridden: true
      };
      byId[entry.id] = entry;
      all.push(entry);
      if (entry.active) active.push(entry);
    });
    return {
      byId,
      active,
      all,
      rows: catRows
    };
  })();
  setCatRegistry(categories);
  const disp = eur => fmt(ceilCur(fromEUR(eur, displayCur, rates), displayCur), displayCur);
  const monthExpenses = expenses.filter(e => {
    if (rangeMode) return e.spent_on >= range.from && e.spent_on <= range.to;
    const [y, m] = e.spent_on.split("-").map(Number);
    return y === month.y && m - 1 === month.m;
  });
  async function updateRates(silent) {
    setRatesLoading(true);
    try {
      const r = await fetchLiveRates();
      await db.from("households").update({
        usd_per_eur: r.usdPerEur,
        cop_per_eur: r.copPerEur,
        rates_updated_at: r.updatedAt
      }).eq("id", hhId);
      if (!silent) showToast(`${t("rates_updated")}: $${r.usdPerEur.toFixed(2)} · COP ${Math.round(r.copPerEur).toLocaleString(numLocale())}`);
    } catch (e) {
      if (!silent) showToast(t("rates_fetch_failed"));
    } finally {
      setRatesLoading(false);
    }
  }
  const addExpense = async exp => {
    const {
      error
    } = await db.from("expenses").insert({
      household_id: hhId,
      amount_orig: exp.amountOrig,
      currency: exp.currency,
      amount_eur: exp.amountEUR,
      rate_used: exp.rateUsed,
      kind: exp.kind,
      payer: exp.payer,
      category: exp.category,
      note: exp.note,
      spent_on: exp.date,
      created_by: user.id
    });
    if (error) {
      showToast(t("save_failed") + error.message);
      return;
    }
    showToast(t("expense_saved"));
    setTab("overview");
    loadAll();
  };
  const updateExpense = async (id, exp) => {
    const {
      error
    } = await db.from("expenses").update({
      amount_orig: exp.amountOrig,
      currency: exp.currency,
      amount_eur: exp.amountEUR,
      rate_used: exp.rateUsed,
      kind: exp.kind,
      payer: exp.payer,
      category: exp.category,
      note: exp.note,
      spent_on: exp.date
    }).eq("id", id);
    if (error) {
      showToast(t("save_failed") + error.message);
      return;
    }
    showToast(t("expense_updated"));
    setEditingExpense(null);
    setTab("overview");
    loadAll();
  };
  const importExpenses = async (parsedRows, onProgress) => {
    const batchSize = 50;
    for (let i = 0; i < parsedRows.length; i += batchSize) {
      const batch = parsedRows.slice(i, i + batchSize).map(exp => {
        const eur = toEUR(exp.amount, exp.currency, rates);
        return {
          household_id: hhId,
          amount_orig: exp.amount,
          currency: exp.currency,
          amount_eur: Math.round(eur * 100) / 100,
          rate_used: perEur(exp.currency, rates),
          kind: exp.kind,
          payer: exp.payer,
          category: exp.category,
          note: exp.note,
          spent_on: exp.date,
          created_by: user.id
        };
      });
      const {
        error
      } = await db.from("expenses").insert(batch);
      if (error) throw new Error(t("rows_failed", {
        from: i + 1,
        to: i + batch.length
      }) + ": " + error.message);
      if (onProgress) onProgress(Math.min(i + batchSize, parsedRows.length), parsedRows.length);
    }
    showToast(t("expenses_imported", {
      n: parsedRows.length
    }));
    loadAll();
  };
  const deleteExpense = async id => {
    await db.from("expenses").delete().eq("id", id);
    loadAll();
  };
  const saveBudgets = async b => {
    await db.from("budgets").delete().eq("household_id", hhId);
    const rows = Object.entries(b).map(([category, monthly_eur]) => ({
      household_id: hhId,
      category,
      monthly_eur
    }));
    if (rows.length) await db.from("budgets").insert(rows);
    showToast(t("budgets_saved"));
    loadAll();
  };
  const saveRates = async r => {
    await db.from("households").update({
      usd_per_eur: r.usdPerEur,
      cop_per_eur: r.copPerEur,
      rates_updated_at: new Date().toISOString()
    }).eq("id", hhId);
    showToast(t("rates_saved"));
    loadAll();
  };
  const saveSource = async src => {
    await db.from("households").update({
      rate_source: src
    }).eq("id", hhId);
    showToast(t("source_saved"));
    loadAll();
  };
  // Household timezone. Validated before it is stored, because an unknown
  // zone would silently push imported transactions onto the wrong calendar
  // day rather than failing visibly.
  const saveTimezone = async tz => {
    const clean = String(tz || "").trim();
    if (!window.SyncHealth.isValidTimezone(clean)) {
      setErr(t("tz_invalid"));
      return false;
    }
    setHousehold(h => h ? { ...h, timezone: clean } : h);
    const { error } = await db.from("households").update({
      timezone: clean
    }).eq("id", hhId);
    if (error) {
      setErr(error.message);
      return false;
    }
    showToast(t("tz_saved"));
    return true;
  };
  const saveColor = async (who, hex) => {
    // Apply locally first so the swatch (and every screen using it) updates
    // the instant you click, instead of waiting on a round trip.
    if (who === "shared") {
      setHousehold(h => h ? { ...h, shared_color: hex } : h);
    } else {
      const slot = who === "p0" ? 0 : 1;
      setMembers(ms => ms.map(m => m.slot === slot ? { ...m, color: hex } : m));
    }
    let error;
    if (who === "shared") {
      ({ error } = await db.from("households").update({
        shared_color: hex
      }).eq("id", hhId));
    } else {
      const slot = who === "p0" ? 0 : 1;
      const member = members.find(m => m.slot === slot);
      if (member) ({ error } = await db.from("profiles").update({
        color: hex
      }).eq("id", member.id));
    }
    if (error) {
      showToast(t("save_failed") + error.message);
    } else {
      showToast(t("color_saved"));
    }
    loadAll();
  };
  if (!household) return /*#__PURE__*/React.createElement("div", {
    style: {
      padding: 60,
      textAlign: "center",
      color: "var(--muted)"
    }
  }, t("loading_household"));
  return /*#__PURE__*/React.createElement("div", {
    style: S.appRoot
  }, /*#__PURE__*/React.createElement("header", {
    style: S.topbar
  }, /*#__PURE__*/React.createElement("div", {
    style: S.brand
  }, /*#__PURE__*/React.createElement("span", {
    style: S.brandMark
  }), " Our", /*#__PURE__*/React.createElement("b", {
    style: {
      color: "var(--green)"
    }
  }, "Spending")), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      alignItems: "center",
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: S.curSwitch
  }, CURRENCIES.map(c => /*#__PURE__*/React.createElement("button", {
    key: c,
    style: {
      ...S.curBtn,
      ...(displayCur === c ? S.curOn : {})
    },
    onClick: () => setDisplayCur(c)
  }, c === "COP" ? "COP" : SYMBOL[c]))), /*#__PURE__*/React.createElement("button", {
    style: S.iconBtn,
    onClick: loadAll,
    title: t("refresh")
  }, "⟳"), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.iconBtn,
      // The `border` shorthand, not borderColor: S.iconBtn sets the
      // shorthand, and React warns when a rerender swaps between the two
      // forms for the same value -- which happens every time this tab is
      // toggled. A console full of warnings is one where a real error is
      // never noticed.
      ...(tab === "settings" ? {
        border: "1px solid var(--green)",
        color: "var(--green)"
      } : {})
    },
    onClick: () => setTab("settings"),
    title: t("settings"),
    "aria-label": t("settings")
  }, "⚙"), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.iconBtn,
      ...(tab === "control" ? {
        border: "1px solid var(--green)",
        color: "var(--green)"
      } : {})
    },
    onClick: () => setTab("control"),
    title: t("cc_title"),
    "aria-label": t("cc_title")
  }, "📡"))), /*#__PURE__*/React.createElement("div", {
    style: S.ratesLine
  }, /*#__PURE__*/React.createElement("span", null, "1€ = $", rates.usdPerEur.toFixed(2), " · COP ", Math.round(rates.copPerEur).toLocaleString(numLocale()), /*#__PURE__*/React.createElement("span", {
    style: {
      opacity: 0.8
    }
  }, " · ", ratesLoading ? t("updating") : timeAgo(rates.updatedAt))), /*#__PURE__*/React.createElement("button", {
    style: S.linkBtn,
    onClick: () => updateRates(false),
    disabled: ratesLoading
  }, ratesLoading ? "…" : t("update_rates"))), /*#__PURE__*/React.createElement("main", {
    style: {
      padding: "4px 16px 16px"
    }
  }, tab === "overview" && /*#__PURE__*/React.createElement(Overview, {
    lang: lang,
    onSetLang: changeLang,
    themeMode: themeMode,
    onSetTheme: changeTheme,
    people: people,
    colors: colors,
    month: month,
    setMonth: setMonth,
    rangeMode: rangeMode,
    setRangeMode: setRangeMode,
    range: range,
    setRange: setRange,
    monthExpenses: monthExpenses,
    disp: disp,
    displayCur: displayCur,
    onDelete: deleteExpense,
    onEdit: exp => {
      setEditingExpense(exp);
      setTab("add");
    }
  }), tab === "add" && /*#__PURE__*/React.createElement(AddExpense, {
    key: editingExpense ? editingExpense.id : "new",
    editingExpense: editingExpense,
    onUpdate: updateExpense,
    onCancelEdit: () => {
      setEditingExpense(null);
      setTab("overview");
    },
    user: user,
    hhId: hhId,
    people: people,
    colors: colors,
    rates: rates,
    defaultCurrency: CURRENCIES.includes(profile.preferred_currency) ? profile.preferred_currency : "EUR",
    saving: false,
    onAdd: addExpense,
    ratesLoading: ratesLoading,
    onUpdateRates: () => updateRates(false)
  }), tab === "budgets" && /*#__PURE__*/React.createElement(Budgets, {
    people: people,
    month: month,
    monthExpenses: monthExpenses,
    budgets: budgets,
    rates: rates,
    disp: disp,
    displayCur: displayCur,
    onSaveBudgets: saveBudgets
  }), tab === "groceries" && /*#__PURE__*/React.createElement(GroceryList, {
    hhId: hhId,
    user: user
  }), tab === "settings" && /*#__PURE__*/React.createElement(SettingsPage, {
    user: user,
    profile: profile,
    household: household,
    colors: colors,
    onSaveColor: saveColor,
    onSaveTimezone: saveTimezone,
    people: people,
    members: members,
    hhId: hhId,
    rates: rates,
    disp: disp,
    displayCur: displayCur,
    lang: lang,
    onSetLang: changeLang,
    themeMode: themeMode,
    onSetTheme: changeTheme,
    categories: categories,
    accounts: accounts,
    cards: cards,
    expenses: expenses,
    rateMap: rateMap,
    onReloadCategories: loadCategories,
    onSaveRates: saveRates,
    onSaveSource: saveSource,
    onImportExpenses: importExpenses,
    onProfileChanged: () => {
      reloadProfile();
      loadAll();
    },
    onHouseholdChanged: loadAll,
    showToast: showToast,
    onOpenControl: () => setTab("control"),
    onSignOut: () => db.auth.signOut()
  }), tab === "control" && /*#__PURE__*/React.createElement(ControlCentre, {
    hhId: hhId,
    user: user,
    accounts: accounts,
    cards: cards,
    expenses: expenses,
    members: members,
    categories: categories,
    people: people,
    rates: rates,
    rateMap: rateMap,
    disp: disp,
    displayCur: displayCur,
    showToast: showToast,
    onChanged: loadAll
  }), tab === "calendar" && /*#__PURE__*/React.createElement(Calendar, {
    hhId: hhId,
    user: user,
    profile: profile,
    people: people,
    colors: colors,
    showToast: showToast
  })), toast && /*#__PURE__*/React.createElement("div", {
    style: S.toast
  }, toast), /*#__PURE__*/React.createElement("nav", {
    style: S.tabbar
  }, /*#__PURE__*/React.createElement(TabBtn, {
    active: tab === "overview",
    onClick: () => {
      setEditingExpense(null);
      setTab("overview");
    },
    icon: "📒",
    label: t("tab_overview")
  }), /*#__PURE__*/React.createElement(TabBtn, {
    active: tab === "groceries",
    onClick: () => setTab("groceries"),
    icon: "🛒",
    label: t("tab_list")
  }), /*#__PURE__*/React.createElement(TabBtn, {
    active: tab === "add",
    onClick: () => {
      setEditingExpense(null);
      setTab("add");
    },
    icon: "＋",
    label: t("tab_add"),
    big: true
  }), /*#__PURE__*/React.createElement(TabBtn, {
    active: tab === "calendar",
    onClick: () => setTab("calendar"),
    icon: "📅",
    label: t("tab_calendar")
  }), /*#__PURE__*/React.createElement(TabBtn, {
    active: tab === "budgets",
    onClick: () => setTab("budgets"),
    icon: "🎯",
    label: t("tab_budgets")
  })));
}
function TabBtn({
  active,
  onClick,
  icon,
  label,
  big
}) {
  return /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.tabBtn,
      ...(active ? S.tabActive : {})
    },
    onClick: onClick,
    "aria-current": active ? "page" : undefined,
    "aria-label": label
  }, /*#__PURE__*/React.createElement("span", {
    style: big ? S.tabIconBig : S.tabIcon
  }, icon), /*#__PURE__*/React.createElement("span", {
    style: S.tabLabel
  }, label));
}
const kindDot = (e, colors) => colorForKind(e.kind, colors);
const kindText = (e, people) => e.kind === "shared" ? t("kind_shared_paid", {
  name: people[e.payer]
}) : t("kind_private", {
  name: e.kind === "p0" ? people[0] : people[1]
});
const initialsOf = name => (name || "").trim().split(/[\s-]+/).filter(Boolean).map(w => w[0]).join("").slice(0, 2).toUpperCase();
const kindInitials = (e, people) => initialsOf(e.kind === "shared" ? people[e.payer] : e.kind === "p0" ? people[0] : people[1]);

// ---------- Overview ----------
function Overview({
  lang,
  onSetLang,
  themeMode,
  onSetTheme,
  people,
  colors,
  month,
  setMonth,
  rangeMode,
  setRangeMode,
  range,
  setRange,
  monthExpenses,
  onDelete,
  onEdit,
  disp,
  displayCur
}) {
  const [fKind, setFKind] = useState(null);
  const [fWho, setFWho] = useState(null);
  const [fCat, setFCat] = useState(null);
  const [search, setSearch] = useState("");
  const [confirmId, setConfirmId] = useState(null);
  // Exact stored amounts when displayCur matches either the deducted or the
  // merchant currency; only a genuine third currency is freshly converted.
  const expenseAmountView = e => ExpenseDisplay.expenseDisplayAmounts(e, displayCur, fmt, disp);
  const shift = d => {
    let m = month.m + d,
      y = month.y;
    if (m < 0) {
      m = 11;
      y--;
    }
    if (m > 11) {
      m = 0;
      y++;
    }
    setMonth({
      y,
      m
    });
  };
  // Totals are built from SPENDING only. A card repayment, a transfer or
  // cash out of an ATM moved money between the household's own accounts and
  // is not spending -- counting a card bill would count the same purchases a
  // second time. Those rows stay in `monthExpenses`, and therefore in the
  // list, because hiding money that moved is worse than showing it.
  const monthSpend = window.ExpenseDisplay.spendingRows(monthExpenses);
  const transferCount = monthExpenses.length - monthSpend.length;
  const total = window.ExpenseDisplay.netTotalEUR(monthSpend);
  const sharedExp = monthSpend.filter(e => e.kind === "shared");
  const sharedTotal = sharedExp.reduce((s, e) => s + Number(e.amount_eur), 0);
  const sharedPaid = [0, 1].map(p => sharedExp.filter(e => e.payer === p).reduce((s, e) => s + Number(e.amount_eur), 0));
  const priv = ["p0", "p1"].map(k => monthSpend.filter(e => e.kind === k).reduce((s, e) => s + Number(e.amount_eur), 0));
  const pct = v => total > 0 ? v / total * 100 : 0;
  let visible = monthExpenses;
  if (fKind === "shared") {
    visible = visible.filter(e => e.kind === "shared");
    if (fWho != null) visible = visible.filter(e => e.payer === fWho);
  } else if (fKind === "private") {
    visible = visible.filter(e => e.kind === "p0" || e.kind === "p1");
    if (fWho != null) visible = visible.filter(e => e.kind === (fWho === 0 ? "p0" : "p1"));
  }
  if (fCat) visible = visible.filter(e => e.category === fCat);
  const q = search.trim().toLowerCase();
  if (q) visible = visible.filter(e => (e.note || "").toLowerCase().includes(q) || catLabel(e.category).toLowerCase().includes(q));
  const groups = {};
  visible.forEach(e => {
    (groups[e.spent_on] = groups[e.spent_on] || []).push(e);
  });
  const dates = Object.keys(groups).sort().reverse();
  const usedCats = [...new Set(monthExpenses.map(e => e.category))];
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      justifyContent: "flex-end",
      gap: 6,
      marginBottom: 8
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      minWidth: 40
    },
    title: t("theme_switch", {
      mode: t("theme_" + themeMode)
    }),
    "aria-label": t("theme_switch", {
      mode: t("theme_" + themeMode)
    }),
    onClick: () => onSetTheme(themeMode === "light" ? "dark" : themeMode === "dark" ? "system" : "light")
  }, themeMode === "light" ? "\u2600\uFE0F" : themeMode === "dark" ? "\uD83C\uDF19" : "\uD83D\uDCF1"), window.I18N.languages.map(l => /*#__PURE__*/React.createElement("button", {
    key: l,
    style: {
      ...S.chip,
      ...(lang === l ? S.chipOn : {})
    },
    onClick: () => onSetLang(l)
  }, l.toUpperCase()))), /*#__PURE__*/React.createElement("input", {
    style: {
      ...S.input,
      marginBottom: 10
    },
    placeholder: t("search_ph"),
    value: search,
    onChange: e => setSearch(e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.chipRow
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      ...(!rangeMode ? S.chipOn : {})
    },
    onClick: () => setRangeMode(false)
  }, t("month")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      ...(rangeMode ? S.chipOn : {})
    },
    onClick: () => setRangeMode(true)
  }, t("custom_period"))), rangeMode ? /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.monthNav,
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("input", {
    type: "date",
    style: {
      ...S.input,
      flex: 1
    },
    value: range.from,
    max: range.to,
    onChange: e => setRange({
      ...range,
      from: e.target.value
    })
  }), /*#__PURE__*/React.createElement("span", {
    style: {
      color: "var(--muted)",
      fontSize: 13
    }
  }, t("to")), /*#__PURE__*/React.createElement("input", {
    type: "date",
    style: {
      ...S.input,
      flex: 1
    },
    value: range.to,
    min: range.from,
    onChange: e => setRange({
      ...range,
      to: e.target.value
    })
  })) : /*#__PURE__*/React.createElement("div", {
    style: S.monthNav
  }, /*#__PURE__*/React.createElement("button", {
    style: S.iconBtn,
    onClick: () => shift(-1)
  }, "‹"), /*#__PURE__*/React.createElement("div", {
    style: {
      fontWeight: 600,
      fontSize: 16
    }
  }, monthName(month.m), " ", month.y), /*#__PURE__*/React.createElement("button", {
    style: S.iconBtn,
    onClick: () => shift(1)
  }, "›")), /*#__PURE__*/React.createElement("div", {
    style: S.hero
  }, /*#__PURE__*/React.createElement("div", {
    style: S.heroLabel
  }, rangeMode ? t("total_for_period") : t("total_this_month"), displayCur), /*#__PURE__*/React.createElement("div", {
    style: S.heroAmount
  }, disp(total)), transferCount > 0 && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.heroLabel,
      marginTop: 2,
      opacity: 0.85
    }
  }, t("transfers_excluded", {
    count: transferCount
  })), /*#__PURE__*/React.createElement("div", {
    style: S.splitBar
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      height: "100%",
      background: colors.shared,
      width: pct(sharedTotal) + "%"
    }
  }), /*#__PURE__*/React.createElement("div", {
    style: {
      height: "100%",
      background: colors.p0,
      width: pct(priv[0]) + "%"
    }
  }), /*#__PURE__*/React.createElement("div", {
    style: {
      height: "100%",
      background: colors.p1,
      width: pct(priv[1]) + "%"
    }
  })), /*#__PURE__*/React.createElement("div", {
    style: S.splitLegend
  }, /*#__PURE__*/React.createElement("span", null, /*#__PURE__*/React.createElement("i", {
    style: {
      ...S.dot,
      background: colors.shared
    }
  }), t("shared") + " ", disp(sharedTotal)), /*#__PURE__*/React.createElement("span", null, /*#__PURE__*/React.createElement("i", {
    style: {
      ...S.dot,
      background: colors.p0
    }
  }), people[0], " ", disp(priv[0])), /*#__PURE__*/React.createElement("span", null, /*#__PURE__*/React.createElement("i", {
    style: {
      ...S.dot,
      background: colors.p1
    }
  }), people[1], " ", disp(priv[1]))), sharedTotal > 0 && /*#__PURE__*/React.createElement("div", {
    style: S.sharedPaid
  }, t("shared_paid_by"), people[0], " ", disp(sharedPaid[0]), " · ", people[1], " ", disp(sharedPaid[1]))), /*#__PURE__*/React.createElement("div", {
    style: S.chipRow
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      ...(!fKind ? S.chipOn : {})
    },
    onClick: () => {
      setFKind(null);
      setFWho(null);
    }
  }, t("all")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      ...(fKind === "shared" ? S.chipOn : {})
    },
    onClick: () => {
      setFKind(fKind === "shared" ? null : "shared");
      setFWho(null);
    }
  }, t("shared")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      ...(fKind === "private" ? S.chipOn : {})
    },
    onClick: () => {
      setFKind(fKind === "private" ? null : "private");
      setFWho(null);
    }
  }, t("private"))), (fKind === "shared" || fKind === "private") && /*#__PURE__*/React.createElement("div", {
    style: S.chipRow
  }, fKind === "shared" && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      ...(fWho == null ? S.chipOn : {})
    },
    onClick: () => setFWho(null)
  }, t("any_payer")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      ...(fWho === 0 ? S.chipOn : {})
    },
    onClick: () => setFWho(fWho === 0 ? null : 0)
  }, fKind === "shared" ? t("paid_by_name", {
    name: people[0]
  }) : people[0]), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.chip,
      ...(fWho === 1 ? S.chipOn : {})
    },
    onClick: () => setFWho(fWho === 1 ? null : 1)
  }, fKind === "shared" ? t("paid_by_name", {
    name: people[1]
  }) : people[1])), usedCats.length > 0 && /*#__PURE__*/React.createElement("div", {
    style: S.chipRow
  }, usedCats.map(c => /*#__PURE__*/React.createElement("button", {
    key: c,
    style: {
      ...S.chip,
      ...(fCat === c ? S.chipOn : {})
    },
    onClick: () => setFCat(fCat === c ? null : c)
  }, catById(c).icon, " ", catLabel(c)))), dates.length === 0 && /*#__PURE__*/React.createElement("div", {
    style: S.empty
  }, q ? t("no_match", {
    q: search.trim()
  }) : rangeMode ? t("no_expenses_period") : t("no_expenses_month", {
    month: monthName(month.m)
  }), /*#__PURE__*/React.createElement("br", null), !q && /*#__PURE__*/React.createElement(React.Fragment, null, t("add_first_via"), /*#__PURE__*/React.createElement("b", null, "＋ " + t("tab_add")), ".")), dates.map(date => {
    const [y, m, d] = date.split("-").map(Number);
    return /*#__PURE__*/React.createElement("div", {
      key: date,
      style: {
        marginBottom: 6
      }
    }, /*#__PURE__*/React.createElement("div", {
      style: S.dayLabel
    }, monthName(m - 1), " ", d), groups[date].map(e => /*#__PURE__*/React.createElement("div", {
      key: e.id,
      style: S.expRow
    }, /*#__PURE__*/React.createElement("div", {
      style: {
        fontSize: 20
      }
    }, catById(e.category).icon), /*#__PURE__*/React.createElement("div", {
      style: {
        flex: 1,
        minWidth: 0
      }
    }, /*#__PURE__*/React.createElement("div", {
      style: S.expTitle
    }, catLabel(e.category), e.note ? ` — ${e.note}` : ""), /*#__PURE__*/React.createElement("div", {
      style: {
        display: "flex",
        alignItems: "center",
        gap: 6,
        marginTop: 2
      }
    }, /*#__PURE__*/React.createElement("span", {
      style: {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 18,
        height: 18,
        borderRadius: "50%",
        background: kindDot(e, colors),
        color: "var(--on-accent)",
        fontSize: 9,
        fontWeight: 700,
        flexShrink: 0
      }
    }, kindInitials(e, people)), /*#__PURE__*/React.createElement("span", {
      style: {
        fontSize: 12,
        fontWeight: 600,
        color: kindDot(e, colors)
      }
    }, kindText(e, people)), e.is_transfer && /*#__PURE__*/React.createElement("span", {
      style: {
        ...S.chip,
        padding: "1px 7px",
        fontSize: 11,
        color: "var(--muted)"
      },
      // Shown, not hidden: the money really did leave the account, and a
      // row nobody can find is how someone concludes the app lost a payment.
      title: t("transfer_hint")
    }, t("transfer_badge")))), /*#__PURE__*/React.createElement("div", {
      style: {
        textAlign: "right"
      }
    }, /*#__PURE__*/React.createElement("div", {
      style: {
        ...S.expAmount,
        // A refund or cashback is stored negative, so it reads as money
        // coming back rather than as a smaller purchase.
        color: Number(e.amount_eur) < 0 ? "var(--green)" : undefined
      }
    }, expenseAmountView(e).primary), expenseAmountView(e).secondary && /*#__PURE__*/React.createElement("div", {
      style: S.origTag
    }, expenseAmountView(e).secondary), confirmId === e.id ? /*#__PURE__*/React.createElement("div", {
      style: {
        display: "flex",
        gap: 4,
        marginTop: 4
      }
    }, /*#__PURE__*/React.createElement("button", {
      style: {
        ...S.miniBtn,
        ...S.miniDanger
      },
      onClick: () => {
        onDelete(e.id);
        setConfirmId(null);
      }
    }, t("delete")), /*#__PURE__*/React.createElement("button", {
      style: S.miniBtn,
      onClick: () => setConfirmId(null)
    }, t("no"))) : /*#__PURE__*/React.createElement("div", {
      style: {
        display: "flex",
        gap: 4,
        marginTop: 4,
        justifyContent: "flex-end"
      }
    }, /*#__PURE__*/React.createElement("button", {
      style: S.miniBtn,
      onClick: () => onEdit(e)
    }, t("edit")), /*#__PURE__*/React.createElement("button", {
      style: S.delBtn,
      onClick: () => setConfirmId(e.id)
    }, "×"))))));
  }));
}

// ---------- Add expense ----------
function AddExpense({
  user,
  hhId,
  people,
  colors,
  rates,
  defaultCurrency,
  onAdd,
  saving,
  ratesLoading,
  onUpdateRates,
  editingExpense,
  onUpdate,
  onCancelEdit
}) {
  const [amount, setAmount] = useState(editingExpense ? String(editingExpense.amount_orig) : "");
  const [currency, setCurrency] = useState(editingExpense ? editingExpense.currency : defaultCurrency);
  const [kind, setKind] = useState(editingExpense ? editingExpense.kind : "shared");
  const [payer, setPayer] = useState(editingExpense ? editingExpense.payer : 0);
  const [confirmLearnRule, setConfirmLearnRule] = useState(null);
  const [category, setCategory] = useState(() => {
    if (editingExpense) return editingExpense.category;
    const act = activeCategories();
    return act.length ? act[0].id : "other";
  });
  const [date, setDate] = useState(editingExpense ? editingExpense.spent_on : todayStr());
  const [note, setNote] = useState(editingExpense ? editingExpense.note || "" : "");
  const [err, setErr] = useState(null);
  const [scanning, setScanning] = useState(false);
  const [scanErr, setScanErr] = useState(null);
  const [scanned, setScanned] = useState(false);
  const scanInputRef = useRef(null);
  const onScanFile = async e => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    setScanErr(null);
    setScanned(false);
    setScanning(true);
    try {
      const image = await withTimeout(resizeReceiptImage(file), 15000, t("scan_photo_slow"));
      const {
        data,
        error
      } = await withTimeout(db.functions.invoke("scan-receipt", {
        body: {
          image,
          mediaType: "image/jpeg"
        }
      }), 45000, t("scan_server_slow"));
      if (error) throw error;
      if (data.error) throw new Error(data.error);
      if (!(data.amount > 0)) throw new Error(t("scan_no_total"));
      setAmount(String(data.amount));
      if (CURRENCIES.includes(data.currency)) setCurrency(data.currency);
      if (data.category && isKnownCategory(data.category)) setCategory(data.category);
      setDate(todayStr());
      if (data.merchant) setNote(String(data.merchant).slice(0, 60));
      setScanned(true);
    } catch (e2) {
      setScanErr(t("scan_failed") + (e2.message || String(e2)));
    } finally {
      setScanning(false);
    }
  };
  const pa = parseFloat(String(amount).replace(",", "."));
  const eur = pa > 0 ? toEUR(pa, currency, rates) : NaN;
  const submit = () => {
    if (!pa || pa <= 0) return setErr(t("enter_valid_amount"));
    setErr(null);
    const finalPayer = kind === "shared" ? payer : kind === "p0" ? 0 : 1;
    const exp = {
      amountOrig: pa,
      currency,
      amountEUR: Math.round(eur * 100) / 100,
      rateUsed: perEur(currency, rates),
      kind,
      payer: finalPayer,
      category,
      date,
      note: note.trim()
    };
    if (editingExpense) {
      // "Always categorize X as Y?" only for an imported expense whose
      // category the user just changed, and only for a real merchant name --
      // a rule keyed on nothing, or on the placeholder this app writes when
      // a provider gave no merchant at all, would either never match or
      // match everything.
      const merchantName = (editingExpense.note || "").trim();
      const {
        normalized
      } = normalizeMerchantForRule(merchantName);
      const eligible = editingExpense.source_provider === "wise" && category !== editingExpense.category && hhId && user && !isGenericMerchantName(normalized);
      if (eligible) {
        setConfirmLearnRule({
          exp,
          normalized,
          display: merchantName,
          categoryId: category
        });
        return;
      }
      onUpdate(editingExpense.id, exp);
      return;
    }
    onAdd(exp);
    setAmount("");
    setNote("");
  };
  const resolveLearnRule = async learn => {
    const pending = confirmLearnRule;
    setConfirmLearnRule(null);
    if (!pending) return;
    if (learn) {
      // Best-effort: a rule that fails to save must never block saving the
      // expense edit itself, which is the thing the user actually asked for.
      try {
        await db.from("merchant_category_rules").upsert({
          household_id: hhId,
          normalized_merchant: pending.normalized,
          display_merchant: pending.display,
          category_key: pending.categoryId,
          source: "manual",
          created_by: user.id
        }, {
          onConflict: "household_id,normalized_merchant"
        });
      } catch (e) {/* best-effort */}
    }
    onUpdate(editingExpense.id, pending.exp);
  };
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("h2", {
    style: S.pageTitle
  }, editingExpense ? t("edit_expense") : t("new_expense")), !editingExpense && /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("input", {
    ref: scanInputRef,
    type: "file",
    accept: "image/*",
    capture: "environment",
    style: {
      display: "none"
    },
    onChange: onScanFile
  }), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginBottom: 14,
      opacity: scanning ? 0.6 : 1
    },
    disabled: scanning,
    onClick: () => scanInputRef.current && scanInputRef.current.click()
  }, scanning ? t("scanning") : t("scan_receipt")), scanErr && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, scanErr), scanned && /*#__PURE__*/React.createElement("div", {
    style: S.okBox
  }, t("scan_done"))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("amount")), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("input", {
    style: S.amountInput,
    inputMode: "decimal",
    placeholder: "0.00",
    value: amount,
    onChange: e => setAmount(e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.seg
  }, CURRENCIES.map(c => /*#__PURE__*/React.createElement("button", {
    key: c,
    style: {
      ...S.segBtn,
      ...(currency === c ? S.segOn : {})
    },
    onClick: () => setCurrency(c)
  }, c === "COP" ? "COP" : SYMBOL[c])))), pa > 0 && /*#__PURE__*/React.createElement("div", {
    style: S.convertHint
  }, currency !== "EUR" && /*#__PURE__*/React.createElement("span", null, fmt(ceilCur(eur, "EUR"), "EUR")), currency !== "USD" && /*#__PURE__*/React.createElement("span", null, fmt(ceilCur(fromEUR(eur, "USD", rates), "USD"), "USD")), currency !== "COP" && /*#__PURE__*/React.createElement("span", null, fmt(ceilCur(fromEUR(eur, "COP", rates), "COP"), "COP")), /*#__PURE__*/React.createElement("span", {
    style: {
      fontWeight: 400,
      color: "var(--muted)"
    }
  }, t("rate_word"), ratesLoading ? t("updating") : timeAgo(rates.updatedAt))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("type")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(kind === "shared" ? {
        background: colors.shared,
        color: "var(--on-accent)"
      } : {})
    },
    onClick: () => setKind("shared")
  }, t("shared")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(kind === "p0" ? {
        background: colors.p0,
        color: "var(--on-accent)"
      } : {})
    },
    onClick: () => setKind("p0")
  }, people[0]), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(kind === "p1" ? {
        background: colors.p1,
        color: "var(--on-accent)"
      } : {})
    },
    onClick: () => setKind("p1")
  }, people[1])), /*#__PURE__*/React.createElement("div", {
    style: S.typeHint
  }, kind === "shared" ? t("type_hint_shared") : t("type_hint_private", {
    name: kind === "p0" ? people[0] : people[1]
  })), kind === "shared" && /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("paid_by")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, people.map((p, i) => /*#__PURE__*/React.createElement("button", {
    key: i,
    style: {
      ...S.segBtn,
      ...(payer === i ? {
        background: i === 0 ? colors.p0 : colors.p1,
        color: "var(--on-accent)"
      } : {})
    },
    onClick: () => setPayer(i)
  }, p)))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("category")), activeCategories().length === 0 && /*#__PURE__*/React.createElement("div", {
    style: S.empty
  }, t("no_active_categories")), /*#__PURE__*/React.createElement("div", {
    style: S.catGrid
  }, activeCategories().map(c => /*#__PURE__*/React.createElement("button", {
    key: c.id,
    style: {
      ...S.catBtn,
      ...(category === c.id ? S.catOn : {})
    },
    onClick: () => setCategory(c.id)
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      fontSize: 18
    }
  }, c.icon), /*#__PURE__*/React.createElement("span", null, catLabel(c))))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("date")), /*#__PURE__*/React.createElement("input", {
    type: "date",
    style: S.input,
    value: date,
    onChange: e => setDate(e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("note_optional")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    placeholder: t("note_ph"),
    value: note,
    maxLength: 60,
    onChange: e => setNote(e.target.value)
  }), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: saving ? 0.6 : 1
    },
    disabled: saving,
    onClick: submit
  }, saving ? t("saving") : editingExpense ? t("save_changes") : t("save_expense")), editingExpense && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 8
    },
    onClick: onCancelEdit
  }, t("cancel")), confirmLearnRule && /*#__PURE__*/React.createElement(LearnMerchantRuleModal, {
    merchant: confirmLearnRule.display,
    categoryLabel: catLabel(catById(confirmLearnRule.categoryId)),
    onConfirm: () => resolveLearnRule(true),
    onSkip: () => resolveLearnRule(false)
  }));
}
function LearnMerchantRuleModal({
  merchant,
  categoryLabel,
  onConfirm,
  onSkip
}) {
  return /*#__PURE__*/React.createElement("div", {
    style: S.modalWrap,
    onClick: onSkip
  }, /*#__PURE__*/React.createElement("div", {
    style: S.modalCard,
    onClick: e => e.stopPropagation()
  }, /*#__PURE__*/React.createElement("h2", {
    style: {
      ...S.pageTitle,
      marginTop: 0
    }
  }, t("learn_rule_title", {
    merchant,
    category: categoryLabel
  })), /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.privacyNote,
      marginTop: 0
    }
  }, t("learn_rule_body")), /*#__PURE__*/React.createElement("button", {
    style: S.primaryBtn,
    onClick: onConfirm
  }, t("learn_rule_yes")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 8
    },
    onClick: onSkip
  }, t("learn_rule_no"))));
}

// ---------- Color swatch picker ----------
function ColorSwatchRow({ label, value, onPick }) {
  return /*#__PURE__*/React.createElement("div", {
    style: { marginBottom: 12 }
  }, /*#__PURE__*/React.createElement("div", {
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("span", null, label), /*#__PURE__*/React.createElement("span", {
    style: {
      width: 20,
      height: 20,
      borderRadius: "50%",
      background: value,
      display: "inline-block",
      border: "1px solid var(--line)"
    }
  })), /*#__PURE__*/React.createElement("div", {
    style: { display: "flex", flexWrap: "wrap", gap: 8, marginTop: 6 }
  }, COLOR_PALETTE.map(hex => /*#__PURE__*/React.createElement("button", {
    key: hex,
    type: "button",
    onClick: () => onPick(hex),
    "aria-label": hex,
    "aria-pressed": value === hex,
    style: {
      width: 28,
      height: 28,
      borderRadius: "50%",
      background: hex,
      border: value === hex ? "3px solid var(--ink)" : "2px solid transparent",
      padding: 0,
      cursor: "pointer"
    }
  }))));
}

// ---------- Budgets & settings ----------
function Budgets({
  people,
  month,
  monthExpenses,
  budgets,
  rates,
  disp,
  displayCur,
  onSaveBudgets,
}) {
  const [draft, setDraft] = useState(() => {
    const d = {};
    budgetCategories(budgets).forEach(c => d[c.id] = budgets[c.id] != null ? String(budgets[c.id]) : "");
    return d;
  });
  const [editing, setEditing] = useState(false);
  // Budgets measure spending, so transfers are excluded here for the same
  // reason as on the dashboard: a card repayment is not a grocery bill.
  const budgetRows = window.ExpenseDisplay.spendingRows(monthExpenses);
  const spentByCat = {};
  budgetRows.forEach(e => {
    spentByCat[e.category] = (spentByCat[e.category] || 0) + Number(e.amount_eur);
  });
  const totalBudget = Object.values(budgets).reduce((s, v) => s + v, 0);
  const totalSpent = window.ExpenseDisplay.netTotalEUR(budgetRows);
  const save = () => {
    const b = {};
    budgetCategories(budgets).forEach(c => {
      const v = parseFloat(String(draft[c.id]).replace(",", "."));
      if (v > 0) b[c.id] = v;
    });
    onSaveBudgets(b);
    setEditing(false);
  };
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("h2", {
    style: S.pageTitle
  }, t("budgets_dash"), monthName(month.m)), /*#__PURE__*/React.createElement("div", {
    style: S.budgetNote
  }, t("budgets_note", {
    cur: displayCur
  })), totalBudget > 0 && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.hero,
      padding: "14px 16px"
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: S.heroLabel
  }, t("total")), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      alignItems: "baseline",
      gap: 6,
      margin: "2px 0 10px"
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      fontSize: 24,
      fontWeight: 800
    }
  }, disp(totalSpent)), /*#__PURE__*/React.createElement("span", {
    style: {
      color: "var(--muted)"
    }
  }, t("of_word"), disp(totalBudget))), /*#__PURE__*/React.createElement(Bar, {
    spent: totalSpent,
    budget: totalBudget
  })), budgetCategories(budgets).map(c => {
    const b = budgets[c.id];
    const sp = spentByCat[c.id] || 0;
    return /*#__PURE__*/React.createElement("div", {
      key: c.id,
      style: S.budgetRow
    }, /*#__PURE__*/React.createElement("div", {
      style: S.budgetHead
    }, /*#__PURE__*/React.createElement("span", null, c.icon, " ", catLabel(c)), editing ? /*#__PURE__*/React.createElement("span", {
      style: {
        display: "flex",
        alignItems: "center",
        gap: 4,
        color: "var(--muted)"
      }
    }, "€ ", /*#__PURE__*/React.createElement("input", {
      style: S.budgetInput,
      inputMode: "decimal",
      placeholder: "—",
      value: draft[c.id],
      onChange: e => setDraft({
        ...draft,
        [c.id]: e.target.value
      })
    })) : /*#__PURE__*/React.createElement("span", null, disp(sp), b ? /*#__PURE__*/React.createElement("span", {
      style: {
        color: "var(--muted)",
        fontWeight: 400
      }
    }, " / ", disp(b)) : null)), b > 0 && !editing && /*#__PURE__*/React.createElement(Bar, {
      spent: sp,
      budget: b
    }));
  }), editing ? /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      flex: 1,
      width: "auto"
    },
    onClick: save
  }, t("save")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      flex: 1,
      width: "auto"
    },
    onClick: () => setEditing(false)
  }, t("cancel"))) : /*#__PURE__*/React.createElement("button", {
    style: S.ghostBtn,
    onClick: () => setEditing(true)
  }, t("edit_budgets")));
}

// ---------- Settings ----------
const CURRENCY_CHOICES = ["EUR", "USD", "COP"];
// Palette offered for member/shared colours. Values are concrete hex so they
// survive light/dark theme switches and round-trip through the database.
function SettingsPage({
  user,
  profile,
  household,
  colors,
  onSaveColor,
  onSaveTimezone,
  people,
  members,
  hhId,
  rates,
  disp,
  displayCur,
  lang,
  onSetLang,
  themeMode,
  onSetTheme,
  categories,
  accounts,
  cards,
  expenses,
  rateMap,
  onReloadCategories,
  onSaveRates,
  onSaveSource,
  onImportExpenses,
  onProfileChanged,
  onHouseholdChanged,
  showToast,
  onOpenControl,
  onSignOut
}) {
  const [name, setName] = useState(profile.display_name || "");
  const [savingName, setSavingName] = useState(false);
  const [rateDraft, setRateDraft] = useState({
    usd: String(rates.usdPerEur),
    cop: String(rates.copPerEur)
  });
  const [editRates, setEditRates] = useState(false);
  const [sourceDraft, setSourceDraft] = useState(household && household.rate_source || "wise.com");
  const [editSource, setEditSource] = useState(false);
  const [err, setErr] = useState(null);
  const mySlot = profile.slot === 0 || profile.slot === 1 ? profile.slot : null;

  // --- profile ---
  const saveName = async () => {
    const v = name.trim();
    if (v.length < 2 || v.length > 40) {
      setErr(t("name_invalid"));
      return;
    }
    setSavingName(true);
    setErr(null);
    const {
      error
    } = await db.from("profiles").update({
      display_name: v
    }).eq("id", user.id);
    setSavingName(false);
    if (error) {
      setErr(t("save_failed") + error.message);
      return;
    }
    showToast(t("name_saved"));
    onProfileChanged();
  };
  const saveCurrency = async cur => {
    const {
      error
    } = await db.from("profiles").update({
      preferred_currency: cur
    }).eq("id", user.id);
    if (error) {
      setErr(t("save_failed") + error.message);
      return;
    }
    showToast(t("currency_saved"));
    onProfileChanged();
  };
  const copyCode = () => {
    if (!household || !household.invite_code) return;
    navigator.clipboard.writeText(household.invite_code).then(() => showToast(t("copied")), () => setErr(t("copy_failed")));
  };
  const saveR = () => {
    const usd = parseFloat(String(rateDraft.usd).replace(",", "."));
    const cop = parseFloat(String(rateDraft.cop).replace(",", "."));
    if (!(usd > 0) || !(cop > 0)) {
      setErr(t("rates_invalid"));
      return;
    }
    setErr(null);
    onSaveRates({
      usdPerEur: usd,
      copPerEur: cop
    });
    setEditRates(false);
  };
  const section = title => /*#__PURE__*/React.createElement("h2", {
    style: {
      ...S.pageTitle,
      marginTop: 26
    }
  }, title);
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("h2", {
    style: S.pageTitle
  }, t("settings")), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err),
  // ===== PROFILE =====
  section(t("sec_profile")), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("display_name")), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("input", {
    style: {
      ...S.input,
      flex: 1
    },
    value: name,
    maxLength: 40,
    onChange: e => setName(e.target.value)
  }), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 0,
      width: "auto",
      padding: "0 18px",
      opacity: savingName || name.trim() === (profile.display_name || "") ? 0.6 : 1
    },
    disabled: savingName || name.trim() === (profile.display_name || ""),
    onClick: saveName
  }, t("save"))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("default_currency")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, CURRENCY_CHOICES.map(c => /*#__PURE__*/React.createElement("button", {
    key: c,
    style: {
      ...S.segBtn,
      ...(profile.preferred_currency === c ? S.segOn : {})
    },
    onClick: () => saveCurrency(c)
  }, c === "COP" ? "COP" : SYMBOL[c] + " " + c))), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("default_currency_hint")), mySlot != null && /*#__PURE__*/React.createElement(ColorSwatchRow, {
    label: t("my_colour"),
    value: mySlot === 0 ? colors.p0 : colors.p1,
    onPick: hex => onSaveColor(mySlot === 0 ? "p0" : "p1", hex)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("language")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, window.I18N.languages.map(l => /*#__PURE__*/React.createElement("button", {
    key: l,
    style: {
      ...S.segBtn,
      ...(lang === l ? S.segOn : {})
    },
    onClick: () => onSetLang(l)
  }, l.toUpperCase()))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("appearance")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, ["light", "dark", "system"].map(m => /*#__PURE__*/React.createElement("button", {
    key: m,
    style: {
      ...S.segBtn,
      ...(themeMode === m ? S.segOn : {})
    },
    onClick: () => onSetTheme(m)
  }, t("theme_" + m)))),
  // ===== HOUSEHOLD =====
  section(t("sec_household")), household ? /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("household_name")), /*#__PURE__*/React.createElement("div", {
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("span", null, household.name || "—")), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("household_members")), members.map(m => /*#__PURE__*/React.createElement("div", {
    key: m.id,
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      display: "flex",
      alignItems: "center",
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      width: 14,
      height: 14,
      borderRadius: "50%",
      background: m.slot === 0 ? colors.p0 : colors.p1,
      display: "inline-block"
    }
  }), m.display_name, m.id === user.id ? " · " + t("you") : ""))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("colors")), /*#__PURE__*/React.createElement(ColorSwatchRow, {
    label: t("shared"),
    value: colors.shared,
    onPick: hex => onSaveColor("shared", hex)
  }), /*#__PURE__*/React.createElement(ColorSwatchRow, {
    label: people[0],
    value: colors.p0,
    onPick: hex => onSaveColor("p0", hex)
  }), /*#__PURE__*/React.createElement(ColorSwatchRow, {
    label: people[1],
    value: colors.p1,
    onPick: hex => onSaveColor("p1", hex)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("invite_share")), /*#__PURE__*/React.createElement("div", {
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("code", null, household.invite_code || "—"), /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    onClick: copyCode
  }, t("copy"))), /*#__PURE__*/React.createElement(TimezoneSetting, {
    household: household,
    onSave: onSaveTimezone
  })) : /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("no_household_yet")),
  // ===== IMPORTS: REVIEW QUEUE + HEALTH =====
  // ===== IMPORTS, STATEMENTS, APPLE PAY AND EMAIL =====
  //
  // All of it moved to the control centre in Phase 7. Operating the imports
  // and monitoring them are the same job, and splitting them across two
  // screens meant seeing a problem on one and going to look for the control
  // on the other. What is left here is what an everyday Settings page is
  // for: who you are, what your accounts are, and how money is converted.
  household && /*#__PURE__*/React.createElement(React.Fragment, null, section(t("sec_imports")), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("sec_imports_moved")), /*#__PURE__*/React.createElement("button", {
    style: S.ghostBtn,
    onClick: onOpenControl
  }, t("cc_open"))),
  // ===== ACCOUNTS & CARDS =====
  household && /*#__PURE__*/React.createElement(React.Fragment, null, section(t("sec_accounts")), /*#__PURE__*/React.createElement(AccountsSettings, {
    hhId: hhId,
    user: user,
    members: members,
    accounts: accounts || [],
    cards: cards || [],
    // Read straight off the module-level registry rather than threaded
    // through App: loadAll() refreshes it in the same pass that sets
    // accounts/cards, so by the time this renders it is already current.
    currencies: CURRENCY_REGISTRY,
    onChanged: onHouseholdChanged,
    showToast: showToast
  })),
  // ===== CATEGORIES =====
  household && /*#__PURE__*/React.createElement(React.Fragment, null, section(t("sec_categories")), /*#__PURE__*/React.createElement(CategorySettings, {
    hhId: hhId,
    user: user,
    categories: categories,
    onChanged: onReloadCategories,
    showToast: showToast
  })),
  // ===== CURRENCY & RATES =====
  household && /*#__PURE__*/React.createElement(React.Fragment, null, section(t("sec_rates")), editRates ? /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("span", null, "1 € = $"), /*#__PURE__*/React.createElement("input", {
    style: {
      ...S.input,
      width: 120,
      marginTop: 0
    },
    inputMode: "decimal",
    value: rateDraft.usd,
    onChange: e => setRateDraft({
      ...rateDraft,
      usd: e.target.value
    })
  })), /*#__PURE__*/React.createElement("div", {
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("span", null, "1 € = COP"), /*#__PURE__*/React.createElement("input", {
    style: {
      ...S.input,
      width: 120,
      marginTop: 0
    },
    inputMode: "decimal",
    value: rateDraft.cop,
    onChange: e => setRateDraft({
      ...rateDraft,
      cop: e.target.value
    })
  })), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8,
      marginTop: 10
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 0,
      flex: 1,
      width: "auto"
    },
    onClick: saveR
  }, t("save")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 0,
      flex: 1,
      width: "auto"
    },
    onClick: () => setEditRates(false)
  }, t("cancel")))) : /*#__PURE__*/React.createElement("div", {
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("span", null, "1€ = $", rates.usdPerEur.toFixed(2), " · COP ", Math.round(rates.copPerEur).toLocaleString(numLocale())), /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    onClick: () => {
      setRateDraft({
        usd: String(rates.usdPerEur),
        cop: String(rates.copPerEur)
      });
      setEditRates(true);
    }
  }, t("edit"))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("rate_source")), editSource ? /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("input", {
    style: S.input,
    value: sourceDraft,
    onChange: e => setSourceDraft(e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8,
      marginTop: 10
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 0,
      flex: 1,
      width: "auto"
    },
    onClick: () => {
      onSaveSource(sourceDraft.trim() || "wise.com");
      setEditSource(false);
    }
  }, t("save")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 0,
      flex: 1,
      width: "auto"
    },
    onClick: () => setEditSource(false)
  }, t("cancel")))) : /*#__PURE__*/React.createElement("div", {
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("span", null, "🌐 ", household.rate_source || "wise.com"), /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    onClick: () => {
      setSourceDraft(household.rate_source || "wise.com");
      setEditSource(true);
    }
  }, t("edit"))), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("privacy_note")), /*#__PURE__*/React.createElement(ImportExpenses, {
    people: people,
    rates: rates,
    onImport: onImportExpenses
  }), /*#__PURE__*/React.createElement(CalendarSync, {
    hhId: hhId,
    user: user,
    people: people,
    showToast: showToast
  })), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 24,
      color: "var(--danger)",
      borderColor: "var(--danger)"
    },
    onClick: onSignOut
  }, t("sign_out")));
}

// ---------- Wise Gmail import ----------
// Personal Wise accounts cannot read balance statements over the API, so
// transactions are read from the Wise notification emails that already arrive
// in the user's own Gmail. The app polls a deliberately narrow Gmail search
// (Wise's sender, a two-day window) with a read-only scope.
//
// There is deliberately no Wise API token field here, and no forwarding
// address: nothing on this screen talks to the Wise API or to an inbound
// email provider.

// Household timezone. Decides which calendar day an imported transaction is
// filed under -- 23:40 in Bogota is the NEXT day in UTC, so a household that
// never sets this has late-evening spending land on tomorrow.
//
// A stored value always wins over the browser's zone. The browser is only ever
// a SUGGESTION for a household that has none, so opening Settings while
// travelling cannot silently repoint an established household's days; the user
// has to press Save.
function TimezoneSetting({ household, onSave }) {
  const browserTz = React.useMemo(() => window.SyncHealth.browserTimezone(), []);
  const field = window.SyncHealth.timezoneFieldState(household && household.timezone, browserTz);
  const [draft, setDraft] = useState(field.value);
  const [busy, setBusy] = useState(false);
  // Re-seed only when the STORED value changes, so typing is never clobbered.
  React.useEffect(() => {
    setDraft(window.SyncHealth.timezoneFieldState(household && household.timezone, browserTz).value);
  }, [household && household.timezone, browserTz]);

  const stored = field.storedValue;
  const dirty = draft.trim() !== (stored || "");
  const valid = window.SyncHealth.isValidTimezone(draft);

  const save = async () => {
    setBusy(true);
    await onSave(draft);
    setBusy(false);
  };

  return /*#__PURE__*/React.createElement(React.Fragment, null,
    /*#__PURE__*/React.createElement("div", { style: S.fieldLabel }, t("tz_label")),
    /*#__PURE__*/React.createElement("div", { style: S.privacyNote },
      stored ? t("tz_current", { tz: stored }) : t("tz_unset")),
    field.isSuggestion && !stored && /*#__PURE__*/React.createElement("div", {
      style: S.privacyNote
    }, t("tz_suggested", { tz: field.suggestion })),
    /*#__PURE__*/React.createElement("div", { style: S.namesRow },
      /*#__PURE__*/React.createElement("input", {
        style: { ...S.input, marginTop: 0, flex: 1 },
        value: draft,
        placeholder: "America/Bogota",
        "aria-label": t("tz_label"),
        onChange: e => setDraft(e.target.value)
      }),
      /*#__PURE__*/React.createElement("button", {
        style: S.miniBtn,
        disabled: busy || !dirty || !valid,
        onClick: save
      }, busy ? t("prov_working") : t("save"))),
    draft.trim() && !valid && /*#__PURE__*/React.createElement("div", {
      style: { ...S.privacyNote, color: "var(--danger)" }
    }, t("tz_invalid")));
}

function GmailImportSettings({
  user,
  showToast
}) {
  const [conn, setConn] = useState(null);
  const [counts, setCounts] = useState({
    unparsed: 0
  });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const load = useCallback(async () => {
    const {
      data,
      error
    } = await db.from("email_import_connections").select("id,enabled,status,account_email,granted_scopes,last_message_at,last_checked_at,last_synced_at,last_error,created_at").eq("user_id", user.id).eq("provider", "gmail").limit(1);
    if (error) {
      setLoading(false);
      setErr(error.message);
      return;
    }
    setErr(null);
    const row = data && data[0] || null;
    setConn(row);
    if (row) {
      // Two cheap head-counts rather than pulling the ledger down: the raw
      // bodies are not readable by the client at all, and the counts are the
      // only ledger detail this screen needs.
      const [unparsed, imported] = await Promise.all([db.from("email_import_messages").select("id", {
        count: "exact",
        head: true
      }).eq("connection_id", row.id).eq("status", "unparsed"), db.from("email_import_messages").select("received_at").eq("connection_id", row.id).eq("status", "imported").order("received_at", {
        ascending: false
      }).limit(1)]);
      setCounts({
        unparsed: unparsed.count || 0,
        lastImport: imported.data && imported.data[0] ? imported.data[0].received_at : null
      });
    }
    setLoading(false);
  }, [user.id]);
  useEffect(() => {
    load();
  }, [load]);
  // Google redirects back with ?gmail=<status>. Surfaced once, then stripped
  // from the URL so a refresh does not replay the toast.
  useEffect(() => {
    let status = null;
    try {
      status = new URLSearchParams(window.location.search).get("gmail");
    } catch (e) {
      return;
    }
    if (!status) return;
    if (status === "connected") showToast(t("gmi_connected"));else setErr(t("gmi_err_" + status) === "gmi_err_" + status ? t("gmi_err_failed") : t("gmi_err_" + status));
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("gmail");
      window.history.replaceState({}, "", url.toString());
    } catch (e) {/* ignore */}
    load();
  }, [load, showToast]);
  const run = async (fn, okMsg) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      if (okMsg) showToast(okMsg);
      await load();
    } catch (e) {
      setErr(e && e.message ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // The consent URL is built server-side so the client id, the client secret
  // and the PKCE verifier never pass through the browser.
  const connect = () => run(async () => {
    const {
      data,
      error
    } = await db.functions.invoke("gmail-oauth-start", {
      body: {}
    });
    if (error) throw new Error(error.message);
    if (data && data.error) throw new Error(t("gmi_err_" + data.error) === "gmi_err_" + data.error ? t("gmi_err_failed") : t("gmi_err_" + data.error));
    if (!data || !data.url) throw new Error(t("gmi_err_failed"));
    window.location.href = data.url;
  });
  const syncNow = () => run(async () => {
    const {
      data,
      error
    } = await db.functions.invoke("gmail-sync", {
      body: {}
    });
    if (error) throw new Error(error.message);
    if (data && data.error) throw new Error(t("gmi_err_" + data.error) === "gmi_err_" + data.error ? t("gmi_err_failed") : t("gmi_err_" + data.error));
    showToast(t("gmi_synced", {
      n: data && data.expensesImported || 0
    }));
  });
  const disconnect = () => run(async () => {
    const {
      data,
      error
    } = await db.functions.invoke("gmail-disconnect", {
      body: {}
    });
    if (error) throw new Error(error.message);
    if (data && data.error) throw new Error(t("gmi_err_failed"));
    setConfirmDisconnect(false);
  }, t("gmi_disconnected"));
  const enabled = !!(conn && conn.enabled);
  // A dead refresh token is its own state: only reconnecting fixes it, so it
  // must not look like an ordinary transient error.
  const reconnect = !!(conn && conn.last_error === "reconnect_required");
  // One place decides the state; the pill and the detail lines both read it,
  // so the badge can never disagree with the text underneath it.
  const health = window.SyncHealth.syncHealth(
    conn ? { ...conn, enabled } : null, new Date());
  const PILL_STYLES = {
    none:      { bg: "var(--line)",         fg: "var(--muted)" },
    disabled:  { bg: "var(--line)",         fg: "var(--muted)" },
    reconnect: { bg: "var(--tint-danger)",  fg: "var(--danger)" },
    failed:    { bg: "var(--tint-danger)",  fg: "var(--danger)" },
    delayed:   { bg: "var(--tint-warn, var(--line))", fg: "var(--muted)" },
    awaiting:  { bg: "var(--tint-green)",   fg: "var(--green)" },
    healthy:   { bg: "var(--tint-green)",   fg: "var(--green)" }
  };
  const pill = {
    text: t("gmi_health_" + health.state),
    ...(PILL_STYLES[health.state] || PILL_STYLES.none)
  };
  const halfBtn = extra => ({
    ...S.ghostBtn,
    marginTop: 0,
    width: "auto",
    flex: 1,
    ...extra
  });
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.privacyNote,
      marginTop: 0
    }
  }, t("gmi_intro")), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err, /*#__PURE__*/React.createElement("br", null), (err.includes("does not exist") || err.includes("schema cache")) && t("gmi_missing_table")), loading ? /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("loading")) : /*#__PURE__*/React.createElement("div", {
    style: S.provCard
  }, /*#__PURE__*/React.createElement("div", {
    style: S.provHead
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      ...S.provLogo,
      background: "#9FE870",
      color: "#163300"
    },
    "aria-hidden": "true"
  }, "wise"), /*#__PURE__*/React.createElement("span", {
    style: {
      flex: 1,
      minWidth: 0
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: S.provName
  }, t("gmi_title")), /*#__PURE__*/React.createElement("div", {
    style: S.provMeta
  }, conn && conn.account_email ? conn.account_email : t("gmi_not_connected"))), /*#__PURE__*/React.createElement("span", {
    style: {
      ...S.pill,
      background: pill.bg,
      color: pill.fg
    }
  }, pill.text)), conn && /*#__PURE__*/React.createElement("div", {
    style: {
      marginTop: 10
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: S.provMeta
  }, t("gmi_last_checked") + ": " + timeAgo(conn.last_checked_at)), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("gmi_last_success") + ": " + (health.lastSuccessAt ? timeAgo(health.lastSuccessAt) : t("gmi_never"))), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("gmi_next_expected") + ": " + (health.nextExpectedAt ? new Date(health.nextExpectedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—")), /*#__PURE__*/React.createElement("div", {
    style: S.provMeta
  }, t("gmi_last_import") + ": " + timeAgo(counts.lastImport)), counts.unparsed > 0 && /*#__PURE__*/React.createElement("div", {
    style: S.provMeta
  }, t("gmi_unparsed", {
    n: counts.unparsed
  })), conn.last_error && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.provMeta,
      color: "var(--danger)"
    }
  }, t("gmi_last_error") + ": " + (t("gmi_err_" + conn.last_error) === "gmi_err_" + conn.last_error ? conn.last_error : t("gmi_err_" + conn.last_error)))), /*#__PURE__*/React.createElement("div", {
    style: {
      marginTop: 12
    }
  }, !conn ? /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: connect
  }, busy ? t("prov_working") : t("gmi_connect")) : /*#__PURE__*/React.createElement("div", null, reconnect && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: connect
  }, busy ? t("prov_working") : t("gmi_reconnect")), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8,
      marginTop: 10
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: halfBtn({
      opacity: busy ? 0.6 : 1
    }),
    disabled: busy,
    onClick: syncNow
  }, busy ? t("prov_working") : t("gmi_sync_now")), /*#__PURE__*/React.createElement("button", {
    style: halfBtn({
      color: "var(--danger)",
      opacity: busy ? 0.6 : 1
    }),
    disabled: busy,
    onClick: () => setConfirmDisconnect(true)
  }, t("gmi_disconnect")))))), conn && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.privacyNote,
      marginTop: 12
    }
  }, /*#__PURE__*/React.createElement("b", null, t("gmi_label_title")), /*#__PURE__*/React.createElement("div", {
    style: {
      marginTop: 4
    }
  }, t("gmi_label_1")), /*#__PURE__*/React.createElement("div", {
    style: {
      marginTop: 2
    }
  }, t("gmi_label_2")), /*#__PURE__*/React.createElement("div", {
    style: {
      marginTop: 2
    }
  }, t("gmi_label_3"))), confirmDisconnect && /*#__PURE__*/React.createElement(GmailDisconnectModal, {
    busy: busy,
    onCancel: () => setConfirmDisconnect(false),
    onConfirm: disconnect
  }));
}
function GmailDisconnectModal({
  busy,
  onCancel,
  onConfirm
}) {
  return /*#__PURE__*/React.createElement("div", {
    style: S.modalWrap,
    onClick: busy ? undefined : onCancel
  }, /*#__PURE__*/React.createElement("div", {
    style: S.modalCard,
    onClick: e => e.stopPropagation()
  }, /*#__PURE__*/React.createElement("h2", {
    style: {
      ...S.pageTitle,
      marginTop: 0
    }
  }, t("gmi_disconnect_title")), /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.privacyNote,
      marginTop: 0
    }
  }, t("gmi_disconnect_body")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      background: "var(--danger)",
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: onConfirm
  }, busy ? t("prov_working") : t("gmi_disconnect")), /*#__PURE__*/React.createElement("button", {
    style: S.ghostBtn,
    disabled: busy,
    onClick: onCancel
  }, t("cancel"))));
}

// ---------- Settings -> Statements (Phase 5) ----------
//
// Upload, preview, confirm. The file is read in the browser, sent once to be
// parsed in memory, and never stored anywhere — the preview comes back with
// the normalised transactions, and confirming sends those back rather than
// the file again. So nothing approves a re-parse of something the person
// never saw.
//
// The summary before confirming is the point of the whole screen. A
// statement overlapping one already imported is the normal case, not an
// error, and seeing "28 already imported, 3 new" is what makes that obvious
// instead of alarming.

const STATEMENT_OUTCOME_ICON = {
  new: "✨",
  matched: "🔗",
  duplicate: "⏭️",
  review: "❓",
  skipped: "–"
};

function StatementImport({
  accounts,
  showToast,
  onChanged
}) {
  const [accountId, setAccountId] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [preview, setPreview] = useState(null);
  const [fileName, setFileName] = useState(null);
  const [done, setDone] = useState(null);
  const active = (accounts || []).filter(a => a.active !== false);
  useEffect(() => {
    if (!accountId && active.length) setAccountId(active[0].id);
  }, [active.length]);
  const call = async payload => {
    const {
      data: {
        session
      }
    } = await db.auth.getSession();
    const res = await fetch(SUPABASE_URL + "/functions/v1/statement-import", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        apikey: SUPABASE_ANON_KEY,
        authorization: "Bearer " + (session ? session.access_token : "")
      },
      body: JSON.stringify(payload)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ? t("st_err_" + body.error) === "st_err_" + body.error ? body.error : t("st_err_" + body.error) : String(res.status));
    return body;
  };
  const onFile = async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setErr(null);
    setDone(null);
    setPreview(null);
    setFileName(file.name);
    setBusy(true);
    try {
      // Read in the browser. The file itself never touches storage, and the
      // only copy that leaves the device is the one this call parses in
      // memory.
      const text = await file.text();
      const body = await call({
        mode: "preview",
        text,
        accountId
      });
      setPreview(body);
    } catch (e2) {
      setErr(t("st_failed") + (e2.message || String(e2)));
    }
    setBusy(false);
    // Let the same file be chosen again after a correction.
    e.target.value = "";
  };
  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setErr(null);
    try {
      // Only what was previewed. Nothing is re-parsed, so what is written is
      // exactly what was on screen.
      const toWrite = preview.transactions.filter(r => r.outcome !== "duplicate");
      const body = await call({
        mode: "commit",
        accountId,
        transactions: toWrite,
        // The period the preview showed, sent back with the rows so the
        // coverage ledger records exactly the span that was on screen. The
        // file is not re-read, so this is the only way the server can know
        // what it covered.
        period: preview.period || null,
        format: preview.format
      });
      setDone(body.results);
      setPreview(null);
      showToast(t("st_imported"));
      if (onChanged) onChanged();
    } catch (e2) {
      setErr(t("st_failed") + (e2.message || String(e2)));
    }
    setBusy(false);
  };
  const counts = preview ? preview.counts : null;
  const willWrite = preview ? preview.transactions.filter(r => r.outcome !== "duplicate").length : 0;
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("st_hint")), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), !active.length && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, t("st_no_accounts")), active.length > 0 && /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("st_account")), /*#__PURE__*/React.createElement("select", {
    style: S.input,
    value: accountId,
    onChange: e => {
      setAccountId(e.target.value);
      setPreview(null);
    }
  }, active.map(a => /*#__PURE__*/React.createElement("option", {
    key: a.id,
    value: a.id
  }, a.label + " · " + a.currency))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("st_file")), /*#__PURE__*/React.createElement("input", {
    type: "file",
    accept: ".csv,.txt,.xml,.sta,.940,text/csv,text/plain,application/xml,text/xml",
    style: {
      ...S.input,
      padding: 8
    },
    disabled: busy,
    onChange: onFile
  }), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("st_formats"))), busy && /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("st_working")),
  // ---- the summary, before anything is written ----
  preview && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.provCard,
      padding: 12,
      marginTop: 12
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      fontWeight: 600
    }
  }, t("st_preview_title", {
    file: fileName || "",
    format: t("st_format_" + preview.format) === "st_format_" + preview.format ? preview.format : t("st_format_" + preview.format)
  })),
  // The period, and whether the FILE said so. A CSV cannot claim "and
  // there was nothing else that week", so coverage built on its rows is a
  // weaker claim than a period the bank stated -- and the difference is
  // said here rather than left for the dashboard to imply.
  preview.period && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.privacyNote,
      marginTop: 6
    }
  }, t(preview.period.source === "stated" ? "st_period_stated" : "st_period_inferred", {
    from: preview.period.start,
    to: preview.period.end
  })), ["new", "matched", "duplicate", "review"].map(k => /*#__PURE__*/React.createElement("div", {
    key: k,
    style: {
      ...S.namesRow,
      marginTop: 6,
      fontSize: 13
    }
  }, /*#__PURE__*/React.createElement("span", null, STATEMENT_OUTCOME_ICON[k]), /*#__PURE__*/React.createElement("span", {
    style: {
      flex: 1
    }
  }, t("st_outcome_" + k)), /*#__PURE__*/React.createElement("span", {
    style: {
      fontWeight: 600
    }
  }, counts[k]))), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("st_outcome_help")), !preview.engineEnabled && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, t("st_engine_off")),
  // A short sample, so a wrong column mapping is visible BEFORE import
  // rather than afterwards.
  /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("st_sample")), preview.transactions.slice(0, 5).map((r, i) => /*#__PURE__*/React.createElement("div", {
    key: i,
    style: {
      ...S.namesRow,
      marginTop: 4,
      fontSize: 12
    }
  }, /*#__PURE__*/React.createElement("span", null, STATEMENT_OUTCOME_ICON[r.outcome]), /*#__PURE__*/React.createElement("span", {
    style: {
      width: 82,
      color: "var(--muted)"
    }
  }, r.bookedOn), /*#__PURE__*/React.createElement("span", {
    style: {
      flex: 1,
      minWidth: 0,
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap"
    }
  }, r.counterparty || r.description || "—"), /*#__PURE__*/React.createElement("span", {
    style: {
      fontWeight: 600,
      color: Number(r.amount) < 0 ? "var(--ink)" : "var(--green)"
    }
  }, window.Accounts.formatMoney(Number(r.amount), r.currency, CURRENCY_REGISTRY, numLocale())))), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy || !willWrite || !preview.engineEnabled ? 0.6 : 1
    },
    disabled: busy || !willWrite || !preview.engineEnabled,
    onClick: confirm
  }, t("st_confirm", {
    count: willWrite
  })), /*#__PURE__*/React.createElement("button", {
    style: S.ghostBtn,
    disabled: busy,
    onClick: () => setPreview(null)
  }, t("cancel"))),
  // ---- what happened ----
  done && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.okBox,
      marginTop: 12
    }
  }, t("st_done", {
    imported: done.imported,
    linked: done.linked,
    held: done.held
  })));
}

// ---------- Settings -> Apple Pay (Phase 4) ----------
//
// The setup is done on a phone, by a person, in another app. This screen
// therefore has one job beyond issuing the token: make the five Shortcuts
// steps readable on the device that has to perform them, and make it
// obvious when a step was missed.
//
// The token is shown EXACTLY ONCE, by the call that mints it. There is no
// way to read it back — only its SHA-256 is stored — so the screen keeps it
// in component state until the person leaves, and says so plainly rather
// than letting them discover it later.

const APPLE_PAY_STATE_ICON = {
  healthy: "✅",
  never_used: "⏳",
  failing: "⚠️",
  quiet: "💤",
  disabled: "⏸️"
};

function ApplePaySettings({
  user,
  cards,
  accounts,
  showToast
}) {
  const [health, setHealth] = useState(null);
  const [token, setToken] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const load = useCallback(async () => {
    // Swallowed like every other post-migration read: on a project where
    // 20261209200000 has not been applied this relation does not exist, and
    // PostgREST fails the whole request.
    const {
      data
    } = await db.from("apple_pay_health").select("*").eq("user_id", user.id);
    setHealth(data && data.length ? data[0] : null);
  }, [user.id]);
  useEffect(() => {
    load();
  }, [load]);
  const issue = async rotate => {
    setBusy(true);
    setErr(null);
    setTestResult(null);
    const {
      data,
      error
    } = await db.rpc("issue_apple_pay_token", {
      p_rotate: !!rotate
    });
    setBusy(false);
    setConfirmRotate(false);
    if (error) {
      setErr(error.message.includes("already_issued") ? t("ap_already_issued") : t("ap_issue_failed") + error.message);
      return;
    }
    setToken(String(data));
    showToast(rotate ? t("ap_rotated") : t("ap_issued"));
    load();
  };
  const setEnabled = async enabled => {
    setBusy(true);
    const {
      error
    } = await db.rpc("set_apple_pay_enabled", {
      p_enabled: enabled
    });
    setBusy(false);
    if (error) {
      setErr(t("ap_issue_failed") + error.message);
      return;
    }
    showToast(enabled ? t("ap_enabled") : t("ap_disabled"));
    load();
  };

  // A connection test proves the token and the URL work without writing
  // anything. Setting a Shortcut up is fiddly, and finding out it is wrong
  // while standing in a shop is the worst possible moment.
  const runTest = async () => {
    if (!token) {
      setTestResult({
        ok: false,
        msg: t("ap_test_needs_token")
      });
      return;
    }
    setBusy(true);
    setTestResult(null);
    try {
      const res = await fetch(WEBHOOK_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token
        },
        body: JSON.stringify({
          test: true
        })
      });
      const body = await res.json().catch(() => ({}));
      setTestResult(res.ok ? {
        ok: true,
        msg: t("ap_test_ok")
      } : {
        ok: false,
        msg: t("ap_test_failed") + (body.error || res.status)
      });
    } catch (e) {
      setTestResult({
        ok: false,
        msg: t("ap_test_failed") + (e.message || String(e))
      });
    }
    setBusy(false);
    load();
  };

  // Which Wallet names are configured. This is the mapping from a tap to an
  // account, and a card with no Wallet name set is the single most likely
  // reason a payment arrives and cannot be attributed -- so it is shown
  // here, next to the setup, rather than only on the Accounts screen.
  const accountById = {};
  (accounts || []).forEach(a => accountById[a.id] = a);
  const mapped = (cards || []).filter(c => c.wallet_card_name && c.active !== false);
  const unmapped = (cards || []).filter(c => !c.wallet_card_name && c.active !== false);
  const state = health ? health.state : null;
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("ap_hint")), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err),
  // ---- status ----
  health && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.namesRow,
      marginTop: 12
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      fontSize: 18
    }
  }, APPLE_PAY_STATE_ICON[state] || "❓"), /*#__PURE__*/React.createElement("div", {
    style: {
      flex: 1,
      minWidth: 0
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      fontWeight: 600
    }
  }, t("ap_state_" + state)), /*#__PURE__*/React.createElement("div", {
    style: {
      fontSize: 12,
      color: "var(--muted)"
    }
  }, [health.token_hint ? t("ap_token_hint", {
    hint: health.token_hint
  }) : null, health.last_event_at ? t("ap_last_event") + timeAgo(health.last_event_at) : null, Number(health.events_total) > 0 ? t("ap_events_total", {
    count: health.events_total
  }) : null].filter(Boolean).join(" · "))), /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    disabled: busy,
    onClick: () => setEnabled(!health.enabled)
  }, health.enabled ? t("ap_disable") : t("ap_enable"))), health && health.last_error && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, t("ap_last_error") + health.last_error),
  // ---- the token ----
  !health && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: () => issue(false)
  }, t("ap_create")), token && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.okBox,
      marginTop: 12
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      fontWeight: 600,
      marginBottom: 6
    }
  }, t("ap_token_once")), /*#__PURE__*/React.createElement("div", {
    style: {
      fontFamily: "ui-monospace, monospace",
      fontSize: 11,
      wordBreak: "break-all",
      background: "var(--card)",
      border: "1px solid var(--line)",
      borderRadius: 8,
      padding: 8
    }
  }, token), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.miniBtn,
      marginTop: 8
    },
    onClick: () => navigator.clipboard.writeText(token).then(() => showToast(t("copied")), () => setErr(t("copy_failed")))
  }, t("copy"))),
  // ---- setup steps ----
  health && /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("ap_steps_title")), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("ap_steps_intro")), [1, 2, 3, 4, 5].map(n => /*#__PURE__*/React.createElement("div", {
    key: n,
    style: {
      display: "flex",
      gap: 10,
      marginTop: 10,
      alignItems: "flex-start"
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      ...S.chip,
      border: "1px solid var(--line)",
      minWidth: 24,
      textAlign: "center",
      padding: "2px 8px",
      fontWeight: 700
    }
  }, n), /*#__PURE__*/React.createElement("span", {
    style: {
      flex: 1,
      fontSize: 13,
      lineHeight: 1.5
    }
  }, t("ap_step_" + n)))),
  // The URL and the body shape, both copyable: typing either by hand on a
  // phone is where setup goes wrong.
  /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("ap_url_label")), /*#__PURE__*/React.createElement("div", {
    style: {
      fontFamily: "ui-monospace, monospace",
      fontSize: 11,
      wordBreak: "break-all",
      background: "var(--card)",
      border: "1px solid var(--line)",
      borderRadius: 8,
      padding: 8
    }
  }, WEBHOOK_URL), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.miniBtn,
      marginTop: 6
    },
    onClick: () => navigator.clipboard.writeText(WEBHOOK_URL).then(() => showToast(t("copied")), () => setErr(t("copy_failed")))
  }, t("copy")), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("ap_body_label")), /*#__PURE__*/React.createElement("div", {
    style: {
      fontFamily: "ui-monospace, monospace",
      fontSize: 11,
      whiteSpace: "pre-wrap",
      background: "var(--card)",
      border: "1px solid var(--line)",
      borderRadius: 8,
      padding: 8
    }
  }, APPLE_PAY_BODY_EXAMPLE), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("ap_body_hint")),
  // ---- connection test ----
  /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: runTest
  }, t("ap_test")), testResult && /*#__PURE__*/React.createElement("div", {
    style: testResult.ok ? S.okBox : S.errBox
  }, testResult.msg),
  // ---- card mapping ----
  /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("ap_cards_title")), mapped.length === 0 && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, t("ap_no_cards_mapped")), mapped.map(c => /*#__PURE__*/React.createElement("div", {
    key: c.id,
    style: {
      ...S.namesRow,
      marginTop: 6,
      fontSize: 13
    }
  }, /*#__PURE__*/React.createElement("span", null, "💳"), /*#__PURE__*/React.createElement("span", {
    style: {
      flex: 1,
      minWidth: 0
    }
  }, c.wallet_card_name), /*#__PURE__*/React.createElement("span", {
    style: {
      color: "var(--muted)"
    }
  }, accountById[c.account_id] ? accountById[c.account_id].label : "?"))), unmapped.length > 0 && /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("ap_unmapped_cards", {
    count: unmapped.length
  })),
  // ---- rotate / revoke ----
  /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("ap_rotate_hint")), confirmRotate ? /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.namesRow,
      marginTop: 8
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      flex: 1,
      fontSize: 13
    }
  }, t("ap_rotate_confirm")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.miniBtn,
      ...S.miniDanger
    },
    disabled: busy,
    onClick: () => issue(true)
  }, t("ap_rotate")), /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    disabled: busy,
    onClick: () => setConfirmRotate(false)
  }, t("cancel"))) : /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.miniBtn,
      marginTop: 8
    },
    disabled: busy,
    onClick: () => setConfirmRotate(true)
  }, t("ap_rotate"))));
}

// ---------- Settings -> Imports: the review queue and import health ----------
//
// Phase 3. Two lists, both deliberately small.
//
// The review queue holds the observations reconciliation refused to decide on
// its own. The whole design goal is that it is usually EMPTY: a person should
// only be asked when the answer genuinely cannot be derived, so a queue that
// fills up is a signal that a rule needs fixing, not a worklist to grind
// through. That is why it renders as nothing at all when there is nothing to
// do, rather than as an empty table with headings.
//
// Import health is the other half: "72 messages could not be parsed" is not
// something anyone can act on. Grouped by what actually happened, with
// newsletters marked as not actionable, it becomes a short list where every
// line has a next step.

const REVIEW_ICON = {
  fuzzy_candidate: "🔍",
  ambiguous_candidates: "🔀",
  unknown_account: "🏦",
  unsupported_currency: "💱",
  missing_amount: "❓",
  reversal_target_not_found: "↩️",
  stale_observed: "⏳"
};

function ReviewQueue({
  hhId,
  user,
  accounts,
  expenses,
  rateMap,
  onChanged,
  showToast
}) {
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(null);
  const load = useCallback(async () => {
    // Swallowed on purpose, like every other post-Phase-1 read: on a project
    // where the migration has not been applied this relation does not exist,
    // and PostgREST fails the whole request. A missing migration should cost
    // a feature, not the Settings screen.
    const {
      data
    } = await db.from("transaction_review_queue").select("*").eq("household_id", hhId).order("created_at", {
      ascending: false
    });
    setRows(data || []);
  }, [hhId]);
  useEffect(() => {
    load();
  }, [load]);

  // Realtime: a sync that queues something should make it appear without a
  // reload, the same way an imported expense does.
  useEffect(() => {
    const ch = db.channel("rq-" + hhId).on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "transaction_events"
    }, load).subscribe();
    return () => db.removeChannel(ch);
  }, [hhId, load]);
  const expenseById = {};
  (expenses || []).forEach(e => expenseById[e.id] = e);
  const accountById = {};
  (accounts || []).forEach(a => accountById[a.id] = a);

  // Marking an event reviewed never deletes it: the observation stays, which
  // is what makes the decision auditable afterwards.
  const resolve = (row, patch, okMsg) => {
    setBusy(true);
    setErr(null);
    db.from("transaction_events").update({
      ...patch,
      needs_review: false,
      reviewed_at: new Date().toISOString(),
      reviewed_by: user.id
    }).eq("id", row.id).then(({
      error
    }) => {
      setBusy(false);
      if (error) {
        setErr(t("review_failed") + error.message);
        return;
      }
      setOpen(null);
      showToast(okMsg);
      load();
      if (onChanged) onChanged();
    });
  };

  // "Same transaction": the event joins an expense that already exists, and
  // no second ledger row is created.
  const linkTo = (row, expenseId) => resolve(row, {
    expense_id: expenseId,
    match_method: "manual_link",
    review_reason: null
  }, t("review_linked"));

  // "Not the same": nothing is linked. The event is marked seen so it leaves
  // the queue; it is NOT turned into an expense here, because the amount an
  // ambiguous event carries is exactly what could not be trusted.
  const dismiss = row => resolve(row, {
    review_reason: null
  }, t("review_dismissed"));

  // "Create it as its own transaction": the event becomes a ledger row of
  // its own, using the amount and currency the source actually stated.
  //
  // DUPLICATE PREVENTION, in three parts:
  //   1. the button is only offered while the event has no expense;
  //   2. the event is CLAIMED first, with a filter that only matches a row
  //      still waiting -- if someone else (or a second tap) got there first,
  //      the update touches nothing and this stops before creating anything;
  //   3. the expense is created only after that claim succeeded.
  // Which is also why the claim comes first: an expense created before the
  // claim could be orphaned by losing the race, and an orphaned expense is
  // money on the ledger nobody can trace.
  const createFrom = async row => {
    const cur = String(row.amount_currency || "").toUpperCase();
    const rate = window.Accounts.perEur(cur, rateMap || {});
    if (rate === null) {
      // Never convert at a rate the household does not hold.
      setErr(t("review_needs_rate", { currency: cur }));
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const claimed = await db.from("transaction_events").update({
        needs_review: false,
        review_reason: null,
        reviewed_at: new Date().toISOString(),
        reviewed_by: user.id
      }).eq("id", row.id).eq("needs_review", true).is("expense_id", null).select("id");
      if (claimed.error) throw new Error(claimed.error.message);
      if (!claimed.data || !claimed.data.length) {
        // Someone else resolved it between the list loading and this tap.
        setBusy(false);
        setOpen(null);
        showToast(t("review_already_done"));
        load();
        return;
      }

      const signed = window.Accounts.signedForKind(Number(row.amount_value), row.kind, row.direction || "out");
      const ins = await db.from("expenses").insert({
        household_id: hhId,
        amount_orig: signed,
        currency: cur,
        amount_eur: Math.round(signed / rate * 100) / 100,
        rate_used: rate,
        kind: "shared",
        payer: 0,
        category: "other",
        note: String(row.merchant_raw || t("review_manual_note")).slice(0, 60),
        spent_on: String(row.occurred_at || "").slice(0, 10) || new Date().toISOString().slice(0, 10),
        created_by: user.id,
        account_id: row.account_id || null,
        occurred_at: row.occurred_at || null,
        verification: "manual",
        is_transfer: window.Accounts.isTransferEventKind(row.kind)
      }).select("id");
      if (ins.error) throw new Error(ins.error.message);
      const expenseId = ins.data && ins.data[0] && ins.data[0].id;
      await db.from("transaction_events").update({
        expense_id: expenseId,
        match_method: "manual_link"
      }).eq("id", row.id);
      setBusy(false);
      setOpen(null);
      showToast(t("review_created"));
      load();
      if (onChanged) onChanged();
    } catch (e) {
      setBusy(false);
      setErr(t("review_failed") + (e.message || String(e)));
    }
  };
  if (!rows.length) {
    return /*#__PURE__*/React.createElement("div", {
      style: S.privacyNote
    }, t("review_empty"));
  }
  const line = r => {
    const cur = r.amount_currency;
    const amount = window.Accounts.formatMoney(Number(r.amount_value), cur, CURRENCY_REGISTRY, numLocale());
    const acct = r.account_id && accountById[r.account_id];
    return [amount, r.merchant_raw, acct ? acct.label : null].filter(Boolean).join(" · ");
  };
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("review_hint")), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), rows.map(r => /*#__PURE__*/React.createElement("div", {
    key: r.id,
    style: {
      ...S.provCard,
      padding: 12
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      alignItems: "center",
      gap: 10
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      fontSize: 18
    }
  }, REVIEW_ICON[r.review_reason] || "❓"), /*#__PURE__*/React.createElement("div", {
    style: {
      flex: 1,
      minWidth: 0
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      fontWeight: 600,
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap"
    }
  }, line(r)), /*#__PURE__*/React.createElement("div", {
    style: {
      fontSize: 12,
      color: "var(--muted)"
    }
  }, t("reason_" + r.review_reason))), /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    disabled: busy,
    "aria-label": t("review_open_named", {
      name: line(r)
    }),
    onClick: () => setOpen(r)
  }, t("review_open"))))), open && /*#__PURE__*/React.createElement(ReviewModal, {
    row: open,
    suggestion: open.suggested_expense_id ? expenseById[open.suggested_expense_id] : null,
    busy: busy,
    onLink: id => linkTo(open, id),
    onDismiss: () => dismiss(open),
    onCreate: () => createFrom(open),
    onCancel: () => setOpen(null),
    describe: line
  }));
}

function ReviewModal({
  row,
  suggestion,
  busy,
  onLink,
  onDismiss,
  onCreate,
  onCancel,
  describe
}) {
  return /*#__PURE__*/React.createElement("div", {
    style: S.modalWrap,
    onClick: onCancel
  }, /*#__PURE__*/React.createElement("div", {
    style: S.modalCard,
    onClick: e => e.stopPropagation()
  }, /*#__PURE__*/React.createElement("h2", {
    style: {
      ...S.pageTitle,
      marginTop: 0
    }
  }, t("review_title")), /*#__PURE__*/React.createElement("div", {
    style: S.modalMeta
  }, describe(row)), /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.privacyNote,
      marginTop: 12
    }
  }, t("reason_help_" + row.review_reason)), suggestion ? /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("review_candidate")), /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.provCard,
      padding: 10,
      marginTop: 4
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      fontWeight: 600
    }
  }, suggestion.note || t("no_note")), /*#__PURE__*/React.createElement("div", {
    style: {
      fontSize: 12,
      color: "var(--muted)"
    }
  }, suggestion.spent_on + " · " + window.Accounts.formatMoney(Number(suggestion.amount_orig), suggestion.currency, CURRENCY_REGISTRY, numLocale()))), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: () => onLink(suggestion.id)
  }, t("review_same")), /*#__PURE__*/React.createElement("button", {
    style: S.ghostBtn,
    disabled: busy,
    onClick: onDismiss
  }, t("review_different"))) :
  // No candidate to offer. Two honest actions: enter it as its own
  // transaction, or acknowledge it and move on. Creating it is offered
  // only where the amount is usable -- a reversal states the shop's
  // amount, not the account's, so there is nothing trustworthy to enter.
  /*#__PURE__*/React.createElement(React.Fragment, null, row.review_reason !== "reversal_target_not_found" && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: onCreate
  }, t("review_create")), /*#__PURE__*/React.createElement("button", {
    style: row.review_reason === "reversal_target_not_found" ? {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    } : S.ghostBtn,
    disabled: busy,
    onClick: onDismiss
  }, t("review_acknowledge"))), /*#__PURE__*/React.createElement("button", {
    style: S.ghostBtn,
    disabled: busy,
    onClick: onCancel
  }, t("cancel")), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("review_keeps_history"))));
}

// ---------- Import health ----------
function ImportHealth({
  hhId
}) {
  const [rows, setRows] = useState([]);
  const load = useCallback(async () => {
    const {
      data
    } = await db.from("import_health").select("*").eq("household_id", hhId);
    setRows(data || []);
  }, [hhId]);
  useEffect(() => {
    load();
  }, [load]);
  if (!rows.length) return null;

  // Actionable first, then by how many. A newsletter count is context, not a
  // task, so it sorts below the things that need a person.
  const sorted = rows.slice().sort((a, b) => a.actionable === b.actionable ? Number(b.message_count) - Number(a.message_count) : a.actionable ? -1 : 1);
  const actionable = sorted.filter(r => r.actionable);
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, actionable.length ? t("import_health_hint") : t("import_health_clean")), sorted.map((r, i) => /*#__PURE__*/React.createElement("div", {
    key: i,
    style: {
      ...S.namesRow,
      marginTop: 8,
      opacity: r.actionable ? 1 : 0.6
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      fontSize: 15
    }
  }, r.actionable ? "⚠️" : "✓"), /*#__PURE__*/React.createElement("span", {
    style: {
      flex: 1,
      minWidth: 0,
      fontSize: 13
    }
    // A detail of "-" means the message simply worked and carries no
    // explanation; showing a bare dash in a list of outcomes reads like
    // something is missing.
  }, r.detail === "-" ? t("detail_ok") : t("detail_" + r.detail) === "detail_" + r.detail ? r.detail : t("detail_" + r.detail)), /*#__PURE__*/React.createElement("span", {
    style: {
      fontSize: 13,
      fontWeight: 600
    }
  }, r.message_count))));
}

// ---------- Settings -> Accounts & cards (Phase 1) ----------
// The decisions -- validation, grouping, which accounts a card may settle to,
// what "archive" means -- all live in accounts.js, so they are asserted by
// tests/accounts.test.js without a browser. Everything below only renders
// those answers and writes rows.
//
// `h` is React.createElement. The rest of this file was produced by Babel and
// spells it out; these components are written by hand, and three levels of
// nested createElement() calls are unreadable at that length.
const h = React.createElement;

const ACCOUNT_KIND_ICON = {
  payment: "🏦",
  credit_card: "💳",
  ewallet: "📲",
  cash: "💵"
};

// One message from the field -> code map accounts.js returns. Showing the
// first problem keeps the modal short; the field order is the form's order,
// so the message always points at something the user can see.
const firstFieldError = (prefix, errors, order) => {
  for (const f of order) {
    if (errors[f]) return t(prefix + "_err_" + f + "_" + errors[f]);
  }
  return t("save_failed");
};

const ACCOUNT_FIELD_ORDER = ["label", "institution", "kind", "currency", "settles_to_account_id"];
const CARD_FIELD_ORDER = ["label", "kind", "last4", "wallet_card_name"];

// ---------- Recurring expense editor (Phase 6) ----------
//
// The form that lets a person OWN a subscription rather than only accept
// what the app noticed: create one before its first charge, change its
// price, say how it is split, pause it over the summer, archive it when it
// ends.
//
// It never writes an expense. Saving this form produces a RULE, and a rule
// only ever produces a forecast -- which is why the screen can say, in so
// many words, that nothing here will appear in a total.

const RECUR_CADENCE_OPTIONS = ["weekly", "fortnightly", "monthly", "quarterly", "yearly"];

function RecurringEditor({
  rule,
  hhId,
  user,
  accounts,
  cards,
  categories,
  people,
  onClose,
  onSaved,
  showToast
}) {
  const editing = !!(rule && rule.id);
  const blank = {
    label: "",
    cadence: "monthly",
    interval_count: 1,
    anchor_day: new Date().getDate(),
    expected_amount: "",
    currency: (accounts[0] && accounts[0].currency) || "EUR",
    amount_mode: "fixed",
    tolerance_pct: 5,
    account_id: (accounts.find(a => a.active !== false) || {}).id || "",
    card_id: "",
    category: "other",
    expense_kind: "shared",
    payer: 0,
    starts_on: "",
    ends_on: ""
  };
  const [f, setF] = useState(() => {
    if (!editing) return blank;
    return {
      label: rule.label || "",
      cadence: rule.cadence || "monthly",
      interval_count: rule.interval_count || 1,
      anchor_day: rule.anchor_day || 1,
      expected_amount: String(rule.expected_amount == null ? "" : rule.expected_amount),
      currency: rule.currency || "EUR",
      amount_mode: rule.amount_mode || "fixed",
      tolerance_pct: rule.tolerance_pct == null ? 5 : rule.tolerance_pct,
      account_id: rule.account_id || "",
      card_id: rule.card_id || "",
      category: rule.category || "other",
      expense_kind: rule.expense_kind || "shared",
      payer: rule.payer == null ? 0 : rule.payer,
      starts_on: rule.starts_on || "",
      ends_on: rule.ends_on || ""
    };
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const set = (k, v) => setF(prev => ({ ...prev, [k]: v }));

  const active = accounts.filter(a => a.active !== false);
  const accountCards = cards.filter(c => c.account_id === f.account_id && c.active !== false);
  const monthBased = f.cadence !== "weekly" && f.cadence !== "fortnightly";
  const amount = parseFloat(String(f.expected_amount).replace(",", "."));
  const merchantKey = window.Recurrence.normalizeMerchant(f.label);

  const save = async () => {
    setErr(null);
    if (!f.label.trim()) { setErr(t("rc_err_label")); return; }
    // The merchant key is how a charge is recognised later. A label that
    // normalises to nothing -- "€€€", "---" -- would match every charge with
    // no description, so it is refused here rather than matching wildly.
    if (!merchantKey) { setErr(t("rc_err_label_key")); return; }
    if (!(amount > 0)) { setErr(t("rc_err_amount")); return; }
    if (!f.account_id) { setErr(t("rc_err_account")); return; }
    if (f.ends_on && f.starts_on && f.ends_on < f.starts_on) { setErr(t("rc_err_dates")); return; }

    const payload = {
      household_id: hhId,
      account_id: f.account_id,
      card_id: f.card_id || null,
      merchant_norm: merchantKey,
      label: f.label.trim(),
      currency: f.currency,
      cadence: f.cadence,
      interval_count: Number(f.interval_count) || 1,
      anchor_day: monthBased ? Number(f.anchor_day) || 1 : null,
      expected_amount: amount,
      amount_mode: f.amount_mode,
      tolerance_pct: Number(f.tolerance_pct),
      category: f.category || null,
      expense_kind: f.expense_kind,
      payer: f.expense_kind === "shared" ? Number(f.payer) : null,
      starts_on: f.starts_on || null,
      ends_on: f.ends_on || null
    };
    setBusy(true);
    const { error } = editing
      ? await db.from("recurring_rules").update(payload).eq("id", rule.id)
      : await db.from("recurring_rules").insert({
        ...payload, status: "active", source: "manual", confirmed_by: user.id
      });
    setBusy(false);
    if (error) { setErr(t("save_failed") + error.message); return; }
    showToast(t(editing ? "rc_saved" : "rc_confirmed"));
    onSaved();
  };

  const field = (label, node) => h("div", null,
    h("div", { style: S.fieldLabel }, label), node);

  return h("div", { style: S.modalWrap, onClick: onClose },
    h("div", { style: S.modalCard, onClick: e => e.stopPropagation() },
      h("h3", { style: { ...S.pageTitle, marginTop: 0 } },
        t(editing ? "rc_edit_title" : "rc_new_title")),
      // Said at the top, every time. The one thing a person must not
      // misunderstand about this form.
      h("div", { style: S.privacyNote }, t("rc_editor_note")),
      err && h("div", { style: S.errBox }, err),

      field(t("rc_f_label"), h("input", {
        style: S.input, value: f.label, maxLength: 80,
        placeholder: t("rc_f_label_ph"),
        onChange: e => set("label", e.target.value)
      })),
      f.label && h("div", { style: S.privacyNote },
        t("rc_f_key", { key: merchantKey || "—" })),

      field(t("rc_f_cadence"), h("div", { style: S.chipRow },
        RECUR_CADENCE_OPTIONS.map(c => h("button", {
          key: c,
          style: { ...S.chip, ...(f.cadence === c ? S.chipOn : {}) },
          onClick: () => set("cadence", c)
        }, t("rc_cadence_" + c))))),

      field(t("rc_f_every"), h("div", { style: { ...S.namesRow, gap: 8 } },
        h("input", {
          type: "number", min: 1, max: 52,
          style: { ...S.input, width: 90, marginTop: 0 },
          value: f.interval_count,
          onChange: e => set("interval_count", e.target.value)
        }),
        h("span", { style: { fontSize: 13, color: "var(--muted)" } },
          t("rc_f_every_unit_" + f.cadence)))),

      monthBased && field(t("rc_f_day"), h("input", {
        type: "number", min: 1, max: 31,
        style: { ...S.input, width: 90 },
        value: f.anchor_day,
        onChange: e => set("anchor_day", e.target.value)
      })),
      monthBased && Number(f.anchor_day) > 28 && h("div", { style: S.privacyNote },
        t("rc_f_day_note")),

      field(t("rc_f_amount"), h("div", { style: { ...S.namesRow, gap: 8 } },
        h("input", {
          style: { ...S.input, flex: 1, marginTop: 0 },
          inputMode: "decimal", value: f.expected_amount,
          placeholder: "0.00",
          onChange: e => set("expected_amount", e.target.value)
        }),
        h("select", {
          style: { ...S.input, width: 100, marginTop: 0 },
          value: f.currency,
          onChange: e => set("currency", e.target.value)
        }, CURRENCIES.map(c => h("option", { key: c, value: c }, c))))),

      field(t("rc_f_mode"), h(React.Fragment, null,
        h("div", { style: S.chipRow },
          ["fixed", "variable"].map(m => h("button", {
            key: m,
            style: { ...S.chip, ...(f.amount_mode === m ? S.chipOn : {}) },
            onClick: () => set("amount_mode", m)
          }, t("rc_mode_" + m)))),
        h("div", { style: S.privacyNote }, t("rc_mode_help_" + f.amount_mode)))),

      field(t("rc_f_account"), h("select", {
        style: S.input, value: f.account_id,
        onChange: e => { set("account_id", e.target.value); set("card_id", ""); }
      }, h("option", { value: "" }, t("rc_f_pick")),
        active.map(a => h("option", { key: a.id, value: a.id },
          a.label + " · " + a.currency)))),

      accountCards.length > 0 && field(t("rc_f_card"), h("select", {
        style: S.input, value: f.card_id,
        onChange: e => set("card_id", e.target.value)
      }, h("option", { value: "" }, t("rc_f_any_card")),
        accountCards.map(c => h("option", { key: c.id, value: c.id }, c.label)))),

      field(t("rc_f_category"), h("select", {
        style: S.input, value: f.category,
        onChange: e => set("category", e.target.value)
      }, (categories && categories.active ? categories.active : []).map(c =>
        h("option", { key: c.id, value: c.id }, catLabel(c.id))))),

      field(t("rc_f_split"), h(React.Fragment, null,
        h("div", { style: S.chipRow },
          [["shared", t("owner_shared")], ["p0", people[0]], ["p1", people[1]]].map(([k, lab]) =>
            h("button", {
              key: k,
              style: { ...S.chip, ...(f.expense_kind === k ? S.chipOn : {}) },
              onClick: () => set("expense_kind", k)
            }, lab))),
        f.expense_kind === "shared" && h("div", { style: S.chipRow },
          [0, 1].map(p => h("button", {
            key: p,
            style: { ...S.chip, ...(Number(f.payer) === p ? S.chipOn : {}) },
            onClick: () => set("payer", p)
          }, t("rc_f_paid_by", { name: people[p] })))))),

      field(t("rc_f_starts"), h("input", {
        type: "date", style: S.input, value: f.starts_on,
        onChange: e => set("starts_on", e.target.value)
      })),
      !editing && h("div", { style: S.privacyNote }, t("rc_f_starts_help")),

      field(t("rc_f_ends"), h("input", {
        type: "date", style: S.input, value: f.ends_on,
        onChange: e => set("ends_on", e.target.value)
      })),

      h("button", {
        style: { ...S.primaryBtn, opacity: busy ? 0.6 : 1 },
        disabled: busy,
        onClick: save
      }, t(editing ? "save" : "rc_create")),
      h("button", { style: S.ghostBtn, disabled: busy, onClick: onClose }, t("cancel"))));
}

// ---------- Control centre (Phase 7) ----------
//
// One screen for operating the whole system, so that checking on it never
// again means opening the SQL editor.
//
// Every verdict on this screen comes from control-dashboard.js, which is
// pure and unit-tested, or from a view in the database. Nothing here decides
// whether an integration is healthy, and nothing here invents a number: a
// fact that is missing is RENDERED as missing. A dashboard that shows green
// because it has no data is worse than no dashboard, because it is a reason
// not to look.
//
// The everyday spending screens are untouched. This is deliberately a
// separate destination reached from the header, not a sixth tab competing
// with Add and Overview.

const CONTROL_STATE_ICON = {
  healthy: "✅",
  stale: "💤",
  never_used: "⏳",
  failing: "⚠️",
  reconnect: "🔑",
  disabled: "⏸️",
  not_configured: "➖",
  unknown: "❓"
};
const CONTROL_STATE_COLOR = {
  2: "var(--danger)",
  1: "var(--muted)",
  0: "var(--green)"
};
const MOVEMENT_ICON = {
  spend: "🛒",
  refund: "↩️",
  cashback: "🎁",
  fee: "🏷️",
  transfer: "🔁",
  credit: "＋"
};
const COVERAGE_STATE_ICON = {
  covered: "✅",
  has_gaps: "🕳️",
  stale: "💤",
  never_imported: "➖"
};
const VERIFY_ICON = {
  settled: "🏦",
  notified: "✉️",
  observed: "📱",
  manual: "✍️"
};
// Phase 6. `due` and `arrived` are not problems and are coloured as such;
// only `missed` and a price change are.
const RECUR_STATE_ICON = {
  arrived: "✅",
  due: "📅",
  late: "⏰",
  missed: "⚠️",
  ended: "⏹️",
  no_history: "❓",
  unknown: "❓"
};
const RECUR_STATE_SEVERITY = {
  arrived: 0,
  due: 0,
  late: 1,
  missed: 2,
  ended: 0,
  no_history: 1,
  unknown: 1
};

/** A label for an account id that may no longer exist. */
const accountLabel = (accounts, id) => {
  if (!id) return t("cc_no_account");
  const a = (accounts || []).find(x => x.id === id);
  return a ? a.label : t("cc_unknown_account");
};
const cardLabel = (cards, id) => {
  const c = (cards || []).find(x => x.id === id);
  return c ? c.label : t("cc_unknown_card");
};

function ControlCentre({
  hhId,
  user,
  accounts,
  cards,
  expenses,
  members,
  people,
  categories,
  rates,
  rateMap,
  disp,
  displayCur,
  showToast,
  onChanged
}) {
  const [pane, setPane] = useState("status");
  const [emailConn, setEmailConn] = useState(null);
  const [appleHealth, setAppleHealth] = useState(null);
  const [coverage, setCoverage] = useState([]);
  const [gaps, setGaps] = useState([]);
  const [recent, setRecent] = useState([]);
  const [unconfirmed, setUnconfirmed] = useState([]);
  const [dupes, setDupes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [range, setRange] = useState("month");
  const [rules, setRules] = useState([]);
  const [busyRule, setBusyRule] = useState(null);
  const [editingRule, setEditingRule] = useState(null);
  // Which reads failed. Shown rather than swallowed: a panel that is empty
  // because a query errored looks exactly like a panel that is empty because
  // nothing is wrong, and those are opposite conclusions.
  const [missing, setMissing] = useState([]);

  const load = useCallback(async () => {
    setLoading(true);
    const failed = [];
    // Each read is independent and its failure costs only its own panel.
    // PostgREST fails a whole request for one unknown relation, so a project
    // that has not applied the Phase 7 migration must still get the rest of
    // the screen.
    const get = async (name, run) => {
      try {
        const { data, error } = await run();
        if (error) throw error;
        return data || [];
      } catch (e) {
        failed.push(name);
        return [];
      }
    };
    const [conns, apple, cov, gp, rec, unc, dup, rul] = await Promise.all([
      get("email", () => db.from("email_import_connections").select("*").eq("user_id", user.id).limit(1)),
      get("apple_pay", () => db.from("apple_pay_health").select("*").limit(1)),
      get("coverage", () => db.from("statement_coverage").select("*").eq("household_id", hhId)),
      get("gaps", () => db.from("statement_coverage_gaps").select("*").eq("household_id", hhId)),
      get("recent", () => db.from("recent_imported_transactions").select("*").eq("household_id", hhId).order("spent_on", { ascending: false }).limit(60)),
      get("unconfirmed", () => db.from("unconfirmed_transactions").select("*").eq("household_id", hhId).order("occurred_at", { ascending: false }).limit(50)),
      get("duplicates", () => db.from("possible_duplicate_expenses").select("*").eq("household_id", hhId).limit(50)),
      get("recurring", () => db.from("recurring_rules").select("*").eq("household_id", hhId))
    ]);
    setEmailConn(conns.length ? conns[0] : null);
    setAppleHealth(apple.length ? apple[0] : null);
    setCoverage(cov);
    setGaps(gp);
    setRecent(rec);
    setUnconfirmed(unc);
    setDupes(dup);
    setRules(rul);
    setMissing(failed);
    setLoading(false);
  }, [hhId, user.id]);
  useEffect(() => {
    load();
  }, [load]);

  const CD = window.ControlDashboard;
  const RC = window.Recurrence;
  const now = new Date();
  const integrations = CD.integrationRows({
    emailConnection: emailConn,
    applePayHealth: appleHealth,
    statementCoverage: coverage
  }, now);
  const coverageRows = CD.coverageByAccount(accounts, coverage, gaps, now);

  // The breakdown's window. Defaults to this month so the figures match what
  // the Overview shows; the wider ranges exist because a card's settlement
  // cycle does not fit inside one month.
  const RANGE_DAYS = { month: null, d90: 90, d365: 365, all: null };
  const inRange = e => {
    if (range === "all") return true;
    if (range === "month") {
      const d = new Date();
      return e.spent_on >= `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
    }
    const days = RANGE_DAYS[range];
    const cut = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
    return e.spent_on >= cut;
  };
  // The event kinds the engine recorded, looked up per expense so refunds,
  // cashback and fees are told apart rather than inferred from a sign.
  const kindsByExpense = {};
  recent.forEach(r => {
    if (r.event_kinds) kindsByExpense[r.expense_id] = r.event_kinds;
  });
  const scoped = (expenses || []).filter(inRange).map(e =>
    kindsByExpense[e.id] ? { ...e, event_kinds: kindsByExpense[e.id] } : e);
  const bd = CD.breakdown(scoped);
  const mix = CD.verificationMix(scoped);

  const problems = integrations.filter(r => r.severity === 2).length;
  const attention = unconfirmed.length + dupes.length + gaps.length;
  // Only CONFIRMED rules can want attention. A pattern the app merely
  // noticed must never put a number on a chip.
  const recurringAttention = RC.needsAttention(
    rules.filter(r => r.status === "active"), expenses || [],
    now.toISOString().slice(0, 10)).length;

  const paneBtn = (id, label, badge) => h("button", {
    key: id,
    style: { ...S.chip, ...(pane === id ? S.chipOn : {}) },
    onClick: () => setPane(id)
  }, badge ? label + " · " + badge : label);

  const money = v => disp(v);

  // --- a row of label + value, the shape most of this screen is made of ---
  const factRow = (key, label, value, opts) => h("div", {
    key,
    style: { ...S.namesRow, marginTop: 6, fontSize: 13, gap: 8 }
  }, opts && opts.icon ? h("span", null, opts.icon) : null,
    h("span", { style: { flex: 1, minWidth: 0 } }, label),
    h("span", {
      style: {
        fontWeight: 600,
        color: opts && opts.color ? opts.color : "var(--ink)",
        whiteSpace: "nowrap"
      }
    }, value));

  // =====================================================================
  //  Status
  // =====================================================================
  const statusPane = () => h("div", null,
    h("div", { style: S.hero },
      h("div", { style: S.heroLabel }, t("cc_system")),
      h("div", { style: { ...S.heroAmount, fontSize: 24, margin: "4px 0 10px" } },
        problems ? t("cc_problems", { count: problems })
          : attention ? t("cc_attention", { count: attention })
          : t("cc_all_clear")),
      h("div", { style: { fontSize: 12, color: "var(--muted)" } },
        t("cc_checked", { when: timeAgo(now.toISOString()) }))),

    missing.length > 0 && h("div", { style: S.errBox },
      t("cc_read_failed", { which: missing.join(", ") })),

    h("h3", { style: { ...S.fieldLabel, marginTop: 18 } }, t("cc_integrations")),
    integrations.map(r => h("div", { key: r.integration, style: { ...S.provCard, padding: 12 } },
      h("div", { style: S.provHead },
        h("span", { style: { fontSize: 18 } }, CONTROL_STATE_ICON[r.state] || "❓"),
        h("div", { style: { flex: 1, minWidth: 0 } },
          h("div", { style: S.provName }, t("cc_int_" + r.integration)),
          h("div", { style: S.provMeta }, r.detail || t("cc_int_" + r.integration + "_hint"))),
        h("span", {
          style: {
            ...S.provPill,
            background: "var(--bg)",
            color: CONTROL_STATE_COLOR[r.severity] || "var(--muted)"
          }
        }, t("cc_state_" + r.state))),
      // Last SUCCESS, never last attempt. A job that runs hourly and fails
      // every time would otherwise look busy and healthy.
      factRow(r.integration + "-last", t("cc_last_success"),
        r.lastSuccessAt ? timeAgo(r.lastSuccessAt) : t("cc_never")),
      r.reason && factRow(r.integration + "-why", t("cc_last_error"),
        t("cc_err_" + r.reason) === "cc_err_" + r.reason ? r.reason : t("cc_err_" + r.reason),
        { color: "var(--danger)" }),
      r.state === "reconnect" && h("div", { style: { ...S.privacyNote, marginTop: 8 } },
        t("cc_reconnect_hint")))),

    h("h3", { style: { ...S.fieldLabel, marginTop: 22 } }, t("cc_accounts")),
    !accounts.length
      ? h("div", { style: S.privacyNote }, t("cc_no_accounts"))
      : accounts.filter(a => a.active !== false).map(a => {
        const accCards = (cards || []).filter(c => c.account_id === a.id && c.active !== false);
        const b = bd.byAccount.find(x => x.accountId === a.id);
        return h("div", { key: a.id, style: { ...S.provCard, padding: 12 } },
          h("div", { style: S.provHead },
            h("span", { style: { fontSize: 18 } }, ACCOUNT_KIND_ICON[a.kind] || "🏦"),
            h("div", { style: { flex: 1, minWidth: 0 } },
              h("div", { style: S.provName }, a.label),
              h("div", { style: S.provMeta },
                [t("kind_" + a.kind), a.currency,
                  accCards.length ? t("cc_n_cards", { count: accCards.length }) : t("cc_no_cards")
                ].join(" · "))),
            h("span", { style: { fontWeight: 700, fontSize: 14 } },
              b ? money(b.net) : money(0))),
          accCards.map(c => h("div", {
            key: c.id,
            style: { ...S.provMeta, marginTop: 4, whiteSpace: "normal" }
          }, "↳ " + c.label +
            (c.owner_user_id
              ? " · " + ((members || []).find(m => m.id === c.owner_user_id) || {}).display_name
              : " · " + t("cc_card_no_owner")) +
            (c.wallet_card_name ? " · " + c.wallet_card_name : ""))));
      }));

  // =====================================================================
  //  Activity — what arrived, from where, and how well confirmed
  // =====================================================================
  const activityPane = () => h("div", null,
    h("div", { style: S.privacyNote }, t("cc_activity_hint")),
    h("div", { style: { ...S.namesRow, marginTop: 10, gap: 10 } },
      ["settled", "notified", "observed", "manual"].map(k => h("span", {
        key: k,
        style: { fontSize: 12, color: "var(--muted)" }
      }, VERIFY_ICON[k] + " " + t("cc_verify_" + k) + " " + mix[k])),
      mix.unknown > 0 && h("span", { style: { fontSize: 12, color: "var(--muted)" } },
        "❓ " + t("cc_verify_unknown") + " " + mix.unknown)),
    !recent.length
      ? h("div", { style: S.privacyNote, key: "none" }, t("cc_no_imports"))
      : recent.map(r => {
        const v = CD.verificationOf(r);
        const srcs = CD.sourcesOf(r);
        const mv = CD.movementOf(r);
        return h("div", {
          key: r.expense_id,
          style: { ...S.namesRow, marginTop: 10, fontSize: 13, gap: 8, alignItems: "flex-start" }
        },
          h("span", { title: t("cc_movement_" + mv) }, MOVEMENT_ICON[mv]),
          h("div", { style: { flex: 1, minWidth: 0 } },
            h("div", {
              style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }
            }, r.note || catLabel(r.category)),
            h("div", { style: S.provMeta },
              [r.spent_on,
                srcs.length ? srcs.map(s => t("cc_src_" + s) === "cc_src_" + s ? s : t("cc_src_" + s)).join(" + ") : t("cc_src_none"),
                // A row a person corrected says so: the bank is
                // authoritative about what it booked, not about what it
                // meant, and the screen should not imply otherwise.
                (r.manual_overrides && r.manual_overrides.length) ? t("cc_edited") : null
              ].filter(Boolean).join(" · "))),
          h("div", { style: { textAlign: "right" } },
            h("div", { style: { fontWeight: 600 } },
              window.Accounts.formatMoney(Number(r.amount_orig), r.currency, CURRENCY_REGISTRY, numLocale())),
            h("div", { style: { ...S.provMeta, marginTop: 2 } },
              v ? VERIFY_ICON[v] + " " + t("cc_verify_" + v) : "❓ " + t("cc_verify_unknown"))));
      }));

  // =====================================================================
  //  Coverage — which periods a bank has actually told us about
  // =====================================================================
  const coveragePane = () => h("div", null,
    h("div", { style: S.privacyNote }, t("cc_coverage_hint")),
    !coverageRows.length
      ? h("div", { style: S.privacyNote }, t("cc_no_statement_accounts"))
      : coverageRows.map(r => h("div", { key: r.accountId, style: { ...S.provCard, padding: 12 } },
        h("div", { style: S.provHead },
          h("span", { style: { fontSize: 18 } }, COVERAGE_STATE_ICON[r.state] || "➖"),
          h("div", { style: { flex: 1, minWidth: 0 } },
            h("div", { style: S.provName }, r.label),
            h("div", { style: S.provMeta }, t("cc_cov_" + r.state))),
          r.importCount > 0 && h("span", {
            style: { ...S.provPill, background: "var(--bg)", color: "var(--muted)" }
          }, t("cc_n_imports", { count: r.importCount }))),
        r.state === "never_imported"
          ? h("div", { style: { ...S.privacyNote, marginTop: 8 } }, t("cc_never_imported_hint"))
          : h(React.Fragment, null,
            factRow(r.accountId + "-last", t("cc_last_period"),
              r.lastPeriodStart === r.lastPeriodEnd
                ? String(r.lastPeriodEnd)
                : r.lastPeriodStart + " → " + r.lastPeriodEnd),
            factRow(r.accountId + "-cov", t("cc_covered_through"), String(r.coveredTo)),
            factRow(r.accountId + "-when", t("cc_imported"),
              r.lastImportedAt ? timeAgo(r.lastImportedAt) : t("cc_never")),
            // Said plainly: a CSV cannot claim "and there was nothing else
            // that week", so coverage from one is a weaker statement.
            h("div", { style: { ...S.privacyNote, marginTop: 6 } },
              t(r.periodStated ? "cc_period_stated" : "cc_period_inferred"))),
        r.gaps.map((g, i) => h("div", {
          key: i,
          style: { ...S.namesRow, marginTop: 6, fontSize: 12, color: "var(--danger)" }
        }, h("span", null, "🕳️"), h("span", { style: { flex: 1 } },
          t("cc_gap", { from: g.gap_start, to: g.gap_end, days: g.gap_days })))))),

    // The upload sits next to the holes it fills. Putting it on another
    // screen would mean seeing a gap and then going to look for the control
    // that closes it.
    h("h3", { style: { ...S.fieldLabel, marginTop: 22 } }, t("cc_upload")),
    h(StatementImport, {
      accounts: accounts || [],
      showToast,
      onChanged: () => { load(); if (onChanged) onChanged(); }
    })
  );

  // =====================================================================
  //  Checks — everything that wants a person, and nothing that does not
  // =====================================================================
  const checksPane = () => h("div", null,
    h("h3", { style: S.fieldLabel }, t("cc_review_queue")),
    h(ReviewQueue, {
      hhId,
      user,
      accounts: accounts || [],
      expenses: expenses || [],
      rateMap: rateMap || {},
      showToast,
      onChanged: () => { load(); if (onChanged) onChanged(); }
    }),

    h("h3", { style: { ...S.fieldLabel, marginTop: 22 } }, t("cc_unconfirmed")),
    h("div", { style: S.privacyNote }, t("cc_unconfirmed_hint")),
    !unconfirmed.length
      ? h("div", { style: { ...S.privacyNote, marginTop: 6 } }, t("cc_unconfirmed_none"))
      : unconfirmed.map(r => h("div", {
        key: r.event_id,
        style: { ...S.namesRow, marginTop: 8, fontSize: 13, gap: 8 }
      }, h("span", null, "🔍"),
        h("div", { style: { flex: 1, minWidth: 0 } },
          h("div", {
            style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }
          }, r.merchant_raw || t("cc_no_merchant")),
          h("div", { style: S.provMeta },
            String(r.occurred_at).slice(0, 10) + " · " +
            (t("cc_src_" + r.source) === "cc_src_" + r.source ? r.source : t("cc_src_" + r.source)) +
            " · " + accountLabel(accounts, r.account_id))),
        h("span", { style: { fontWeight: 600 } },
          window.Accounts.formatMoney(Number(r.amount_value), r.amount_currency, CURRENCY_REGISTRY, numLocale())))),

    h("h3", { style: { ...S.fieldLabel, marginTop: 22 } }, t("cc_duplicates")),
    h("div", { style: S.privacyNote }, t("cc_duplicates_hint")),
    !dupes.length
      ? h("div", { style: { ...S.privacyNote, marginTop: 6 } }, t("cc_duplicates_none"))
      : dupes.slice().sort((a, b) => Number(b.same_merchant) - Number(a.same_merchant))
        .map(r => h("div", {
          key: r.expense_a + r.expense_b,
          style: { ...S.provCard, padding: 10 }
        },
          h("div", { style: { ...S.namesRow, fontSize: 13, gap: 8 } },
            h("span", null, r.same_merchant ? "⚠️" : "❔"),
            h("span", { style: { flex: 1, minWidth: 0 } },
              window.Accounts.formatMoney(Number(r.amount_orig), r.currency, CURRENCY_REGISTRY, numLocale()) +
              " · " + accountLabel(accounts, r.account_id))),
          h("div", { style: { ...S.provMeta, whiteSpace: "normal" } },
            t("cc_dup_detail", {
              a: r.spent_on_a,
              b: r.spent_on_b,
              pa: t("cc_src_" + r.provenance_a) === "cc_src_" + r.provenance_a ? r.provenance_a : t("cc_src_" + r.provenance_a),
              pb: t("cc_src_" + r.provenance_b) === "cc_src_" + r.provenance_b ? r.provenance_b : t("cc_src_" + r.provenance_b)
            })))),

    h("h3", { style: { ...S.fieldLabel, marginTop: 22 } }, t("cc_email_outcomes")),
    h(ImportHealth, { hhId })
  );

  // =====================================================================
  //  Connect — the setup, in the same place as the monitoring
  // =====================================================================
  const connectPane = () => h("div", null,
    h("div", { style: S.privacyNote }, t("cc_connect_hint")),
    h("h3", { style: { ...S.fieldLabel, marginTop: 16 } }, t("sec_email_import")),
    h(GmailImportSettings, { user, showToast }),
    h("h3", { style: { ...S.fieldLabel, marginTop: 26 } }, t("sec_apple_pay")),
    h(ApplePaySettings, {
      user,
      cards: cards || [],
      accounts: accounts || [],
      showToast
    })
  );

  // =====================================================================
  //  Breakdown
  // =====================================================================
  const bucketList = (title, buckets, labelOf, limit) => h("div", null,
    h("h3", { style: { ...S.fieldLabel, marginTop: 18 } }, title),
    !buckets.length
      ? h("div", { style: S.privacyNote }, t("cc_nothing_here"))
      : buckets.slice(0, limit || 12).map((b, i) => {
        const share = bd.net > 0 ? Math.max(0, b.net) / bd.net * 100 : 0;
        return h("div", { key: b.key + i, style: { marginTop: 10 } },
          h("div", { style: { ...S.namesRow, fontSize: 13 } },
            h("span", { style: { flex: 1, minWidth: 0 } }, labelOf(b)),
            h("span", { style: { fontWeight: 600 } }, money(b.net))),
          h("div", { style: S.barTrack },
            h("div", {
              style: {
                width: Math.min(100, share) + "%",
                height: "100%",
                background: "var(--green)"
              }
            })));
      }));

  const breakdownPane = () => h("div", null,
    h("div", { style: S.chipRow },
      ["month", "d90", "d365", "all"].map(r => h("button", {
        key: r,
        style: { ...S.chip, ...(range === r ? S.chipOn : {}) },
        onClick: () => setRange(r)
      }, t("cc_range_" + r)))),

    h("div", { style: S.hero },
      h("div", { style: S.heroLabel }, t("cc_net_spending")),
      h("div", { style: S.heroAmount }, money(bd.net)),
      // The five classes, never summed into one figure. A card repayment is
      // the one that matters: counting it would count the purchases it pays
      // for a second time.
      ["spend", "refund", "cashback", "fee", "transfer", "credit"]
        .filter(k => Math.abs(bd.totals[k]) > 0.004)
        .map(k => factRow("tot-" + k, MOVEMENT_ICON[k] + " " + t("cc_movement_" + k),
          money(bd.totals[k]),
          { color: k === "transfer" ? "var(--muted)" : "var(--ink)" })),
      h("div", { style: { ...S.privacyNote, marginTop: 10 } },
        t("cc_transfer_note") +
        (bd.currencies.length > 1
          ? " " + t("cc_multi_currency", { list: bd.currencies.join(", "), cur: displayCur })
          : ""))),

    bucketList(t("cc_by_member"), bd.byMember, b =>
      b.slot === 0 || b.slot === 1 ? (people[b.slot] || t("cc_member_" + b.slot)) : t("cc_no_member")),
    bucketList(t("cc_by_account"), bd.byAccount, b => accountLabel(accounts, b.accountId)),
    bucketList(t("cc_by_method"), bd.byMethod, b =>
      b.cardId ? cardLabel(cards, b.cardId)
        : b.accountId ? t("cc_account_direct", { label: accountLabel(accounts, b.accountId) })
        : t("cc_no_method")),
    bucketList(t("cc_by_category"), bd.byCategory, b =>
      b.category ? catLabel(b.category) : t("cc_no_category")),

    // Stated, not hidden. "41 of 120 rows do not say which card" is a fact
    // about the data; presenting the rest as the whole is not.
    (bd.unknownCard > 0 || bd.unknownAccount > 0) &&
      h("div", { style: { ...S.privacyNote, marginTop: 16 } },
        t("cc_incomplete", {
          cards: bd.unknownCard,
          accounts: bd.unknownAccount,
          total: bd.rowCount
        }))
  );

  // =====================================================================
  //  Recurring — expectations, kept apart from the ledger
  // =====================================================================
  //
  // Everything in this pane is a FORECAST. `Recurrence.outlook()` returns
  // objects with no `id`, no `amount_eur` and no `spent_on`, so nothing here
  // can reach a total even by accident; what is rendered is `expectedOn` and
  // `expectedAmount`, and the screen says so in words as well.
  const recurringPane = () => {
    const today = new Date().toISOString().slice(0, 10);
    const active = rules.filter(r => r.status === "active");
    const paused = rules.filter(r => r.status === "paused");
    const upcoming = RC.outlook(active, expenses || [], today, 45);
    const attention = RC.needsAttention(active, expenses || [], today);
    const monthly = RC.monthlyOutlook(active, today);
    // Suggestions are about the PAST: "this happened three times, a month
    // apart, for the same amount". Only a confirmed rule expects anything.
    const suggestions = RC.detectRules(expenses || [], {
      known: rules.map(r => [r.merchant_norm, r.currency, r.account_id || ""].join("|"))
    });

    const confirm = async s => {
      setBusyRule(s.key);
      const { error } = await db.from("recurring_rules").insert({
        household_id: hhId,
        account_id: s.account_id,
        card_id: s.card_id,
        merchant_norm: s.merchant_norm,
        label: s.label,
        currency: s.currency,
        cadence: s.cadence,
        anchor_day: s.cadence === "weekly" || s.cadence === "fortnightly" ? null : s.anchor_day,
        expected_amount: s.expected_amount,
        previous_amount: s.previous_amount,
        tolerance_pct: s.tolerance_pct,
        status: "active",
        source: "detected",
        confirmed_by: user.id
      });
      setBusyRule(null);
      if (error) showToast(t("save_failed") + error.message);
      else { showToast(t("rc_confirmed")); load(); }
    };

    const dismiss = async s => {
      setBusyRule(s.key);
      const { error } = await db.from("recurring_rules").insert({
        household_id: hhId,
        account_id: s.account_id,
        card_id: s.card_id,
        merchant_norm: s.merchant_norm,
        label: s.label,
        currency: s.currency,
        cadence: s.cadence,
        anchor_day: s.cadence === "weekly" || s.cadence === "fortnightly" ? null : s.anchor_day,
        expected_amount: s.expected_amount,
        tolerance_pct: s.tolerance_pct,
        // Stored rather than forgotten, precisely so it is never suggested
        // again. A screen that asks the same question every month is a
        // screen that gets ignored.
        status: "dismissed",
        source: "detected",
        confirmed_by: user.id
      });
      setBusyRule(null);
      if (error) showToast(t("save_failed") + error.message);
      else load();
    };

    const setStatus = async (rule, status) => {
      setBusyRule(rule.id);
      // `paused_at` and the status have to agree -- the database refuses a
      // paused rule with no timestamp, because one would be impossible to
      // explain on screen.
      const patch = { status, paused_at: status === "paused" ? new Date().toISOString() : null };
      const { error } = await db.from("recurring_rules").update(patch).eq("id", rule.id);
      setBusyRule(null);
      if (error) showToast(t("save_failed") + error.message);
      else load();
    };

    const ruleActions = (r, isPaused) => h("div", { style: { ...S.namesRow, marginTop: 8, gap: 8 } },
      h("button", {
        style: S.miniBtn,
        disabled: busyRule === r.id,
        onClick: () => setEditingRule(r)
      }, t("edit")),
      h("button", {
        style: S.miniBtn,
        disabled: busyRule === r.id,
        onClick: () => setStatus(r, isPaused ? "active" : "paused")
      }, t(isPaused ? "rc_resume" : "rc_pause")),
      !isPaused && h("button", {
        style: S.miniBtn,
        disabled: busyRule === r.id,
        onClick: () => setStatus(r, "ended")
      }, t("rc_mark_ended")),
      h("button", {
        style: S.miniBtn,
        disabled: busyRule === r.id,
        onClick: () => setStatus(r, "archived")
      }, t("rc_archive")));

    const amountOf = (value, cur) =>
      window.Accounts.formatMoney(Number(value), cur, CURRENCY_REGISTRY, numLocale());

    return h("div", null,
      h("div", { style: S.privacyNote }, t("rc_hint")),

      editingRule && h(RecurringEditor, {
        rule: editingRule === "new" ? null : editingRule,
        hhId,
        user,
        accounts: accounts || [],
        cards: cards || [],
        categories,
        people,
        showToast,
        onClose: () => setEditingRule(null),
        onSaved: () => { setEditingRule(null); load(); }
      }),

      // ---- expected monthly spending ----
      //
      // Still a forecast. It is shown in a muted card with the word
      // "expected" on it, never in the hero style the real Net spending
      // figure uses, because two big numbers in the same place is how a
      // forecast gets read as a fact.
      h("div", { style: { ...S.provCard, padding: 14, marginTop: 14 } },
        h("div", { style: S.heroLabel }, t("rc_monthly")),
        !monthly.byCurrency.length
          ? h("div", { style: { ...S.privacyNote, marginTop: 6 } }, t("rc_monthly_none"))
          : h(React.Fragment, null,
            monthly.byCurrency.map(b => h("div", {
              key: b.currency,
              style: { ...S.namesRow, marginTop: 6 }
            },
              h("span", { style: { flex: 1, fontSize: 13, color: "var(--muted)" } },
                t("rc_monthly_in", { cur: b.currency, count: b.count })),
              h("span", { style: { fontWeight: 700 } },
                "≈ " + window.Accounts.formatMoney(b.total, b.currency, CURRENCY_REGISTRY, numLocale())))),
            // Grouped rather than converted: converting a future amount at
            // today's rate would state a figure nobody has ever been charged.
            monthly.byCurrency.length > 1 && h("div", { style: S.privacyNote },
              t("rc_monthly_currencies")),
            monthly.variableCount > 0 && h("div", { style: S.privacyNote },
              t("rc_monthly_variable", { count: monthly.variableCount })))),

      h("button", {
        style: S.ghostBtn,
        onClick: () => setEditingRule("new")
      }, t("rc_add")),

      // ---- what wants a person ----
      attention.length > 0 && h(React.Fragment, null,
        h("h3", { style: { ...S.fieldLabel, marginTop: 16 } }, t("rc_attention")),
        attention.map(s => h("div", {
          key: "att-" + s.ruleId,
          style: { ...S.provCard, padding: 12, borderLeft: "3px solid var(--danger)" }
        },
          h("div", { style: S.provHead },
            h("span", { style: { fontSize: 18 } }, RECUR_STATE_ICON[s.state] || "⚠️"),
            h("div", { style: { flex: 1, minWidth: 0 } },
              h("div", { style: S.provName }, s.label),
              h("div", { style: S.provMeta },
                s.priceChanged
                  ? t("rc_price_changed", {
                    from: amountOf(s.previousAmount, s.currency),
                    to: amountOf(s.lastAmount, s.currency)
                  })
                  : t("rc_missed_detail", {
                    on: s.nextExpectedOn, days: s.daysLate
                  })))),
          h("div", { style: { ...S.privacyNote, marginTop: 6 } },
            s.priceChanged ? t("rc_price_changed_help") : t("rc_missed_help"))))),

      // ---- the forecast ----
      h("h3", { style: { ...S.fieldLabel, marginTop: 18 } }, t("rc_upcoming")),
      h("div", { style: S.privacyNote }, t("rc_upcoming_hint")),
      !upcoming.length
        ? h("div", { style: { ...S.privacyNote, marginTop: 6 } }, t("rc_upcoming_none"))
        : upcoming.map(e => h("div", {
          key: "up-" + e.ruleId,
          style: { ...S.namesRow, marginTop: 10, fontSize: 13, gap: 8 }
        },
          h("span", null, RECUR_STATE_ICON[e.state] || "📅"),
          h("div", { style: { flex: 1, minWidth: 0 } },
            h("div", {
              style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }
            }, e.label),
            h("div", { style: S.provMeta },
              [t("rc_state_" + e.state), e.expectedOn,
                t("rc_cadence_" + e.cadence)].join(" · "))),
          h("span", {
            style: {
              fontWeight: 600,
              // Muted, because this has not happened. A forecast rendered in
              // the same weight as a real amount is a forecast somebody will
              // read as a charge.
              color: RECUR_STATE_SEVERITY[e.state] === 2 ? "var(--danger)" : "var(--muted)"
            }
          }, "≈ " + amountOf(e.expectedAmount, e.currency)))),

      // ---- confirmed rules ----
      h("h3", { style: { ...S.fieldLabel, marginTop: 22 } }, t("rc_active")),
      !active.length
        ? h("div", { style: S.privacyNote }, t("rc_active_none"))
        : active.map(r => {
          const st = RC.ruleStatus(r, expenses || [], today);
          return h("div", { key: r.id, style: { ...S.provCard, padding: 12 } },
            h("div", { style: S.provHead },
              h("span", { style: { fontSize: 18 } }, RECUR_STATE_ICON[st.state] || "📅"),
              h("div", { style: { flex: 1, minWidth: 0 } },
                h("div", { style: S.provName }, r.label),
                h("div", { style: S.provMeta },
                  [t("rc_cadence_" + r.cadence),
                    amountOf(r.expected_amount, r.currency),
                    accountLabel(accounts, r.account_id)].join(" · "))),
              h("span", {
                style: {
                  ...S.provPill,
                  background: "var(--bg)",
                  color: RECUR_STATE_SEVERITY[st.state] === 2 ? "var(--danger)" : "var(--muted)"
                }
              }, t("rc_state_" + st.state))),
            factRow(r.id + "-last", t("rc_last_charge"),
              st.lastSeenOn || t("cc_never")),
            factRow(r.id + "-next", t("rc_next_expected"),
              st.nextExpectedOn || "—"),
            r.amount_mode === "variable" && h("div", { style: S.privacyNote },
              t("rc_mode_help_variable")),
            ruleActions(r, false));
        }),

      // ---- paused ----
      //
      // Listed, not hidden. A paused subscription that nobody remembers
      // pausing is how a charge comes back as a surprise.
      paused.length > 0 && h(React.Fragment, null,
        h("h3", { style: { ...S.fieldLabel, marginTop: 22 } }, t("rc_paused")),
        h("div", { style: S.privacyNote }, t("rc_paused_hint")),
        paused.map(r => h("div", { key: r.id, style: { ...S.provCard, padding: 12, opacity: 0.75 } },
          h("div", { style: S.provHead },
            h("span", { style: { fontSize: 18 } }, "⏸️"),
            h("div", { style: { flex: 1, minWidth: 0 } },
              h("div", { style: S.provName }, r.label),
              h("div", { style: S.provMeta },
                [t("rc_cadence_" + r.cadence),
                  window.Accounts.formatMoney(Number(r.expected_amount), r.currency, CURRENCY_REGISTRY, numLocale()),
                  r.paused_at ? t("rc_paused_since", { when: String(r.paused_at).slice(0, 10) }) : null
                ].filter(Boolean).join(" · ")))),
          ruleActions(r, true)))),

      // ---- suggestions ----
      h("h3", { style: { ...S.fieldLabel, marginTop: 22 } }, t("rc_suggested")),
      h("div", { style: S.privacyNote }, t("rc_suggested_hint")),
      !suggestions.length
        ? h("div", { style: { ...S.privacyNote, marginTop: 6 } }, t("rc_suggested_none"))
        : suggestions.map(s => h("div", { key: s.key, style: { ...S.provCard, padding: 12 } },
          h("div", { style: S.provHead },
            h("span", { style: { fontSize: 18 } }, "🔁"),
            h("div", { style: { flex: 1, minWidth: 0 } },
              h("div", { style: S.provName }, s.label),
              h("div", { style: S.provMeta },
                t("rc_seen_times", {
                  count: s.occurrences,
                  cadence: t("rc_cadence_" + s.cadence),
                  amount: amountOf(s.expected_amount, s.currency)
                })))),
          s.price_changed && h("div", { style: { ...S.privacyNote, marginTop: 6 } },
            t("rc_price_changed", {
              from: amountOf(s.previous_amount, s.currency),
              to: amountOf(s.expected_amount, s.currency)
            })),
          factRow(s.key + "-span", t("rc_between"),
            s.first_seen_on + " → " + s.last_seen_on),
          h("div", { style: { ...S.namesRow, marginTop: 10, gap: 8 } },
            h("button", {
              style: { ...S.miniBtn, borderColor: "var(--green)", color: "var(--green)" },
              disabled: busyRule === s.key,
              onClick: () => confirm(s)
            }, t("rc_confirm")),
            h("button", {
              style: S.miniBtn,
              disabled: busyRule === s.key,
              onClick: () => dismiss(s)
            }, t("rc_not_a_subscription"))))));
  };

  return h("div", null,
    h("h2", { style: S.pageTitle }, t("cc_title")),
    h("div", { style: S.chipRow },
      paneBtn("status", t("cc_pane_status"), problems || null),
      paneBtn("activity", t("cc_pane_activity")),
      paneBtn("coverage", t("cc_pane_coverage"), gaps.length || null),
      paneBtn("checks", t("cc_pane_checks"), attention || null),
      paneBtn("recurring", t("cc_pane_recurring"), recurringAttention || null),
      paneBtn("breakdown", t("cc_pane_breakdown")),
      paneBtn("connect", t("cc_pane_connect"))),
    h("div", { style: { ...S.namesRow, marginTop: 4, justifyContent: "flex-end" } },
      h("button", { style: S.linkBtn, onClick: load, disabled: loading },
        loading ? t("cc_loading") : t("refresh"))),
    pane === "status" && statusPane(),
    pane === "activity" && activityPane(),
    pane === "coverage" && coveragePane(),
    pane === "checks" && checksPane(),
    pane === "recurring" && recurringPane(),
    pane === "breakdown" && breakdownPane(),
    pane === "connect" && connectPane());
}

// A chip row that fits a phone: wraps instead of squeezing, and the labels
// come from i18n so "Shared" and the kinds translate.
function ChipPicker({
  options,
  value,
  onPick,
  disabled
}) {
  return h("div", {
    style: {
      ...S.chipRow,
      flexWrap: "wrap",
      marginTop: 6
    }
  }, options.map(o => h("button", {
    key: String(o.value),
    type: "button",
    disabled: disabled,
    style: {
      ...S.chip,
      // S.chipOn sets borderColor while S.chip sets the `border` shorthand.
      // React warns when a rerender swaps between the two forms for the same
      // value, so keep writing the shorthand here.
      ...(o.value === value ? {
        ...S.chipOn,
        border: "1px solid var(--green)"
      } : {})
    },
    onClick: () => onPick(o.value)
  }, o.label)));
}

function AccountsSettings({
  hhId,
  user,
  members,
  accounts,
  cards,
  currencies,
  onChanged,
  showToast
}) {
  const A = window.Accounts;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [accountForm, setAccountForm] = useState(null);
  const [cardForm, setCardForm] = useState(null);
  const [showArchived, setShowArchived] = useState(false);
  const groups = A.groupAccounts(accounts);
  const byId = {};
  accounts.forEach(a => byId[a.id] = a);
  const cardsOf = id => cards.filter(c => c.account_id === id).sort((x, y) => String(x.label || "").localeCompare(String(y.label || "")));
  const owner = id => A.ownerLabel(id, members, t("owner_shared"));
  const run = async (fn, okMsg) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      if (okMsg) showToast(okMsg);
      setAccountForm(null);
      setCardForm(null);
      onChanged();
    } catch (e) {
      setErr(t("account_save_failed") + (e.message || String(e)));
    } finally {
      setBusy(false);
    }
  };

  // --- accounts ---
  const saveAccount = form => run(async () => {
    // The row is built in accounts.js, and validated as the row rather than
    // as the form, so what the rules see is exactly what the database gets.
    const row = A.accountRow(form, hhId);
    const v = A.validateAccount({
      ...row,
      id: form.id
    }, {
      existingLabels: accounts.filter(a => a.id !== form.id).map(a => a.label),
      currencies: currencies,
      settlementIds: A.settlementOptions(accounts, form.id).map(a => a.id)
    });
    if (!v.ok) throw new Error(firstFieldError("acc", v.errors, ACCOUNT_FIELD_ORDER));
    const {
      error
    } = form.id ? await db.from("accounts").update(row).eq("id", form.id) : await db.from("accounts").insert(row);
    if (error) throw new Error(error.message);
  }, t("account_saved"));

  // Archiving is never a delete: expenses keep their account_id, so a past
  // entry still resolves the name of the card it was paid with.
  const setAccountActive = (acct, next) => run(async () => {
    const {
      error
    } = await db.from("accounts").update(next ? A.restorePatch() : A.archivePatch()).eq("id", acct.id);
    if (error) throw new Error(error.message);
  }, next ? t("account_restored") : t("account_archived"));

  // --- cards ---
  const saveCard = form => run(async () => {
    const siblings = cards.filter(c => c.account_id === form.account_id && c.id !== form.id);
    const row = A.cardRow(form);
    const v = A.validateCard(row, {
      existingLabels: siblings.map(c => c.label),
      // Project-wide, not per account: the database's unique index on
      // lower(wallet_card_name) spans every household, because Phase 4 looks
      // a Wallet event up by that name alone.
      takenWalletNames: cards.filter(c => c.id !== form.id).map(c => c.wallet_card_name)
    });
    if (!v.ok) throw new Error(firstFieldError("card", v.errors, CARD_FIELD_ORDER));
    const {
      error
    } = form.id ? await db.from("account_cards").update(row).eq("id", form.id) : await db.from("account_cards").insert(row);
    if (error) throw new Error(error.message);
  }, t("card_saved"));
  const setCardActive = (card, next) => run(async () => {
    const {
      error
    } = await db.from("account_cards").update(next ? A.restorePatch() : A.archivePatch()).eq("id", card.id);
    if (error) throw new Error(error.message);
  }, next ? t("card_restored") : t("card_archived"));

  // --- form seeds ---
  const newAccount = () => ({
    id: null,
    label: "",
    institution: "",
    kind: "payment",
    currency: CURRENCIES[0] || "EUR",
    owner_user_id: user.id,
    settles_to_account_id: null,
    active: true
  });
  const editAccount = a => ({
    id: a.id,
    label: a.label || "",
    institution: a.institution || "",
    kind: a.kind,
    currency: a.currency,
    owner_user_id: a.owner_user_id || null,
    settles_to_account_id: a.settles_to_account_id || null,
    active: a.active !== false
  });
  const newCard = acct => ({
    id: null,
    account_id: acct.id,
    accountLabel: acct.label,
    label: "",
    kind: acct.kind === "credit_card" ? "credit" : "debit",
    last4: "",
    wallet_card_name: "",
    owner_user_id: acct.owner_user_id || null,
    active: true
  });
  const editCard = (c, acct) => ({
    id: c.id,
    account_id: c.account_id,
    accountLabel: acct ? acct.label : "",
    label: c.label || "",
    kind: c.kind,
    last4: c.last4 || "",
    wallet_card_name: c.wallet_card_name || "",
    owner_user_id: c.owner_user_id || null,
    active: c.active !== false
  });

  // --- rendering ---
  const cardRow = (c, acct) => h("div", {
    key: c.id,
    style: {
      display: "flex",
      alignItems: "center",
      gap: 8,
      marginTop: 8,
      paddingLeft: 4,
      fontSize: 13,
      opacity: c.active ? 1 : 0.5
    }
  }, h("span", {
    style: {
      fontSize: 15
    }
  }, "💳"), h("div", {
    style: {
      flex: 1,
      minWidth: 0
    }
  }, h("div", {
    style: {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap"
    }
  }, c.label + (c.last4 ? " ·· " + c.last4 : "")), h("div", {
    style: {
      fontSize: 11,
      color: "var(--muted)"
    }
  }, [t("card_kind_" + c.kind), owner(c.owner_user_id), c.active ? null : t("inactive")].filter(Boolean).join(" · "))), h("button", {
    style: S.miniBtn,
    disabled: busy,
    // One account with two cards shows three buttons all reading "Edit".
    // Name each one so a screen reader can tell them apart.
    "aria-label": t("edit_card_named", {
      name: c.label
    }),
    title: t("edit_card_named", {
      name: c.label
    }),
    onClick: () => setCardForm(editCard(c, acct))
  }, t("edit")));
  const accountCard = a => {
    const mine = cardsOf(a.id);
    const settlesTo = a.settles_to_account_id ? byId[a.settles_to_account_id] : null;
    return h("div", {
      key: a.id,
      style: {
        ...S.provCard,
        padding: 12,
        opacity: a.active ? 1 : 0.6
      }
    }, h("div", {
      style: {
        display: "flex",
        alignItems: "center",
        gap: 10
      }
    }, h("span", {
      style: {
        fontSize: 20
      }
    }, ACCOUNT_KIND_ICON[a.kind] || "🏦"), h("div", {
      style: {
        flex: 1,
        minWidth: 0
      }
    }, h("div", {
      style: {
        fontWeight: 600,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap"
      }
    }, a.label), h("div", {
      style: {
        fontSize: 12,
        color: "var(--muted)"
      }
    }, [t("kind_" + a.kind), a.institution, a.currency, owner(a.owner_user_id), a.active ? null : t("inactive")].filter(Boolean).join(" · "))), h("button", {
      style: S.miniBtn,
      disabled: busy,
      "aria-label": t("edit_account_named", {
        name: a.label
      }),
      title: t("edit_account_named", {
        name: a.label
      }),
      onClick: () => setAccountForm(editAccount(a))
    }, t("edit"))), settlesTo && h("div", {
      style: {
        fontSize: 12,
        color: "var(--muted)",
        marginTop: 8
      }
    }, "↳ " + t("settles_to_summary", {
      account: settlesTo.label
    })), mine.map(c => cardRow(c, a)), a.active && h("button", {
      style: {
        ...S.miniBtn,
        marginTop: 10
      },
      disabled: busy,
      "aria-label": t("add_card_to", {
        account: a.label
      }),
      title: t("add_card_to", {
        account: a.label
      }),
      onClick: () => setCardForm(newCard(a))
    }, "＋ " + t("add_card")));
  };
  return h("div", null, h("div", {
    style: {
      ...S.privacyNote,
      marginTop: 6
    }
  }, t("accounts_hint")), err && h("div", {
    style: S.errBox
  }, err), !accounts.length && h("div", {
    style: {
      ...S.privacyNote,
      marginTop: 12
    }
  }, t("no_accounts")), h("div", {
    style: {
      display: "flex",
      flexDirection: "column",
      gap: 10
    }
  }, groups.active.map(accountCard)), h("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 12
    },
    disabled: busy,
    onClick: () => setAccountForm(newAccount())
  }, "＋ " + t("add_account")), !!groups.archived.length && h("div", null, h("button", {
    style: {
      ...S.linkBtn,
      marginTop: 14
    },
    onClick: () => setShowArchived(v => !v)
  }, (showArchived ? "▾ " : "▸ ") + t("archived_accounts", {
    count: groups.archived.length
  })), showArchived && h("div", {
    style: {
      display: "flex",
      flexDirection: "column",
      gap: 10,
      marginTop: 10
    }
  }, groups.archived.map(accountCard))), accountForm && h(AccountEditor, {
    form: accountForm,
    members: members,
    accounts: accounts,
    busy: busy,
    onChange: setAccountForm,
    onCancel: () => setAccountForm(null),
    onSave: () => saveAccount(accountForm),
    onArchive: () => setAccountActive(accountForm, false),
    onRestore: () => setAccountActive(accountForm, true)
  }), cardForm && h(CardEditor, {
    form: cardForm,
    members: members,
    busy: busy,
    onChange: setCardForm,
    onCancel: () => setCardForm(null),
    onSave: () => saveCard(cardForm),
    onArchive: () => setCardActive(cardForm, false),
    onRestore: () => setCardActive(cardForm, true)
  }));
}

// ---------- Account edit modal ----------
function AccountEditor({
  form,
  members,
  accounts,
  busy,
  onChange,
  onCancel,
  onSave,
  onArchive,
  onRestore
}) {
  const A = window.Accounts;
  const [confirmArchive, setConfirmArchive] = useState(false);
  const set = (k, v) => onChange({
    ...form,
    [k]: v
  });
  const ownerOptions = [{
    value: null,
    label: t("owner_shared")
  }].concat((members || []).map(m => ({
    value: m.id,
    label: m.display_name || "?"
  })));
  const settlement = A.settlementOptions(accounts, form.id);
  return h("div", {
    style: S.modalWrap,
    onClick: onCancel
  }, h("div", {
    style: S.modalCard,
    onClick: e => e.stopPropagation()
  }, h("h2", {
    style: {
      ...S.pageTitle,
      marginTop: 0
    }
  }, form.id ? t("edit_account") : t("add_account")), h("div", {
    style: S.fieldLabel
  }, t("account_label")), h("input", {
    style: S.input,
    value: form.label,
    maxLength: 40,
    placeholder: t("account_label_ph"),
    onChange: e => set("label", e.target.value)
  }), h("div", {
    style: S.fieldLabel
  }, t("account_institution")), h("input", {
    style: S.input,
    value: form.institution,
    maxLength: 60,
    placeholder: t("account_institution_ph"),
    onChange: e => set("institution", e.target.value)
  }), h("div", {
    style: S.fieldLabel
  }, t("account_kind")), h(ChipPicker, {
    options: A.ACCOUNT_KINDS.map(k => ({
      value: k,
      label: (ACCOUNT_KIND_ICON[k] || "") + " " + t("kind_" + k)
    })),
    value: form.kind,
    disabled: busy,
    onPick: k => onChange({
      ...form,
      kind: k,
      settles_to_account_id: k === "credit_card" ? form.settles_to_account_id : null
    })
  }), h("div", {
    style: S.fieldLabel
  }, t("account_currency")), h(ChipPicker, {
    options: CURRENCIES.map(c => ({
      value: c,
      label: c
    })),
    value: form.currency,
    disabled: busy,
    onPick: c => set("currency", c)
  }), h("div", {
    style: S.fieldLabel
  }, t("account_owner")), h(ChipPicker, {
    options: ownerOptions,
    value: form.owner_user_id || null,
    disabled: busy,
    onPick: v => set("owner_user_id", v)
  }), h("div", {
    style: S.privacyNote
  }, t("account_owner_hint")), form.kind === "credit_card" && h(React.Fragment, null, h("div", {
    style: S.fieldLabel
  }, t("account_settles_to")), h("select", {
    style: S.input,
    value: form.settles_to_account_id || "",
    onChange: e => set("settles_to_account_id", e.target.value || null)
  }, [h("option", {
    key: "",
    value: ""
  }, t("settles_none"))].concat(settlement.map(a => h("option", {
    key: a.id,
    value: a.id
  }, a.label)))), h("div", {
    style: S.privacyNote
  }, t("account_settles_to_hint"))), h("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: onSave
  }, t("save")), h("button", {
    style: S.ghostBtn,
    disabled: busy,
    onClick: onCancel
  }, t("cancel")), form.id && h("div", null, h("div", {
    style: S.privacyNote
  }, t("account_archive_hint")), form.active ? confirmArchive ? h("div", {
    style: {
      ...S.namesRow,
      marginTop: 10
    }
  }, h("span", {
    style: {
      flex: 1,
      fontSize: 13
    }
  }, t("archive_confirm")), h("button", {
    style: {
      ...S.miniBtn,
      ...S.miniDanger
    },
    disabled: busy,
    onClick: onArchive
  }, t("archive")), h("button", {
    style: S.miniBtn,
    disabled: busy,
    onClick: () => setConfirmArchive(false)
  }, t("cancel"))) : h("button", {
    style: {
      ...S.miniBtn,
      marginTop: 10
    },
    disabled: busy,
    onClick: () => setConfirmArchive(true)
  }, t("archive")) : h("button", {
    style: {
      ...S.miniBtn,
      marginTop: 10
    },
    disabled: busy,
    onClick: onRestore
  }, t("restore")))));
}

// ---------- Card edit modal ----------
function CardEditor({
  form,
  members,
  busy,
  onChange,
  onCancel,
  onSave,
  onArchive,
  onRestore
}) {
  const A = window.Accounts;
  const [confirmArchive, setConfirmArchive] = useState(false);
  const set = (k, v) => onChange({
    ...form,
    [k]: v
  });
  const ownerOptions = [{
    value: null,
    label: t("owner_shared")
  }].concat((members || []).map(m => ({
    value: m.id,
    label: m.display_name || "?"
  })));
  return h("div", {
    style: S.modalWrap,
    onClick: onCancel
  }, h("div", {
    style: S.modalCard,
    onClick: e => e.stopPropagation()
  }, h("h2", {
    style: {
      ...S.pageTitle,
      marginTop: 0
    }
  }, form.id ? t("edit_card") : t("add_card")), h("div", {
    style: S.modalMeta
  }, t("card_on_account", {
    account: form.accountLabel
  })), h("div", {
    style: S.fieldLabel
  }, t("card_label")), h("input", {
    style: S.input,
    value: form.label,
    maxLength: 40,
    placeholder: t("card_label_ph"),
    onChange: e => set("label", e.target.value)
  }), h("div", {
    style: S.fieldLabel
  }, t("card_kind")), h(ChipPicker, {
    options: A.CARD_KINDS.map(k => ({
      value: k,
      label: t("card_kind_" + k)
    })),
    value: form.kind,
    disabled: busy,
    onPick: k => set("kind", k)
  }), h("div", {
    style: S.fieldLabel
  }, t("card_owner")), h(ChipPicker, {
    options: ownerOptions,
    value: form.owner_user_id || null,
    disabled: busy,
    onPick: v => set("owner_user_id", v)
  }), h("div", {
    style: S.fieldLabel
  }, t("card_last4")), h("input", {
    style: {
      ...S.input,
      width: 110,
      textAlign: "center",
      letterSpacing: 2
    },
    value: form.last4,
    maxLength: 4,
    inputMode: "numeric",
    placeholder: "1234",
    onChange: e => set("last4", e.target.value.replace(/[^0-9]/g, ""))
  }), h("div", {
    style: S.privacyNote
  }, t("card_last4_hint")), h("div", {
    style: S.fieldLabel
  }, t("card_wallet_name")), h("input", {
    style: S.input,
    value: form.wallet_card_name,
    maxLength: 60,
    placeholder: t("card_wallet_name_ph"),
    onChange: e => set("wallet_card_name", e.target.value)
  }), h("div", {
    style: S.privacyNote
  }, t("card_wallet_name_hint")), h("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: onSave
  }, t("save")), h("button", {
    style: S.ghostBtn,
    disabled: busy,
    onClick: onCancel
  }, t("cancel")), form.id && h("div", null, h("div", {
    style: S.privacyNote
  }, t("card_archive_hint")), form.active ? confirmArchive ? h("div", {
    style: {
      ...S.namesRow,
      marginTop: 10
    }
  }, h("span", {
    style: {
      flex: 1,
      fontSize: 13
    }
  }, t("archive_confirm")), h("button", {
    style: {
      ...S.miniBtn,
      ...S.miniDanger
    },
    disabled: busy,
    onClick: onArchive
  }, t("archive")), h("button", {
    style: S.miniBtn,
    disabled: busy,
    onClick: () => setConfirmArchive(false)
  }, t("cancel"))) : h("button", {
    style: {
      ...S.miniBtn,
      marginTop: 10
    },
    disabled: busy,
    onClick: () => setConfirmArchive(true)
  }, t("archive")) : h("button", {
    style: {
      ...S.miniBtn,
      marginTop: 10
    },
    disabled: busy,
    onClick: onRestore
  }, t("restore")))));
}

// ---------- Category settings ----------
// Storage model is sparse on purpose: a household_categories row exists only
// where a household deviates from the built-in defaults (renamed, re-iconed,
// switched off) or defines a category of its own. A household with no rows —
// including every brand-new one — therefore starts with the full built-in set
// active, and no default is ever duplicated per household.
function CategorySettings({
  hhId,
  user,
  categories,
  onChanged,
  showToast
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [editing, setEditing] = useState(null);

  // Writes the household's deviation for one category. If a built-in ends up
  // matching the default again, its row is removed rather than left behind, so
  // the table keeps holding only real differences.
  const writeOverride = async (cat, next) => {
    const label = (next.label || "").trim() || null;
    const icon = (next.icon || "").trim() || null;
    const active = next.active !== false;
    if (!cat.custom) {
      const deviates = !!label || (!!icon && icon !== cat.defaultIcon) || !active;
      if (!deviates) {
        if (cat.rowId) {
          const {
            error
          } = await db.from("household_categories").delete().eq("id", cat.rowId);
          if (error) throw new Error(error.message);
        }
        return;
      }
    }
    const {
      error
    } = await db.from("household_categories").upsert({
      household_id: hhId,
      category_key: cat.id,
      is_custom: !!cat.custom,
      label,
      icon,
      active,
      archived_at: active ? null : cat.custom ? new Date().toISOString() : null,
      created_by: user.id
    }, {
      onConflict: "household_id,category_key"
    });
    if (error) throw new Error(error.message);
  };
  const run = async (fn, okMsg) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      if (okMsg) showToast(okMsg);
      setEditing(null);
      onChanged();
    } catch (e) {
      setErr(t("category_save_failed") + (e.message || String(e)));
    } finally {
      setBusy(false);
    }
  };
  const toggle = cat => run(() => writeOverride(cat, {
    label: cat.label,
    icon: cat.custom ? cat.icon : cat.icon === cat.defaultIcon ? null : cat.icon,
    active: !cat.active
  }), cat.active ? t("category_disabled") : t("category_enabled"));

  // "Remove" never risks history: a category that was ever booked against is
  // archived instead of deleted, so old expenses keep resolving their label.
  const removeCategory = cat => run(async () => {
    // budgets has NO id column -- its primary key is composite
    // (household_id, category). PostgREST rejects the WHOLE request when
    // select= names a column that does not exist, so `select("id")` here made
    // bud.error truthy and this function threw every time, leaving custom
    // categories unremovable. Counting over a column that is actually there
    // fixes it; household_id is in the composite key, so it cannot go away
    // without a deliberate schema change. tests/migration-replay.test.js now
    // checks every select() in this file against the real schema.
    const [exp, bud] = await Promise.all([db.from("expenses").select("id", {
      count: "exact",
      head: true
    }).eq("household_id", hhId).eq("category", cat.id), db.from("budgets").select("household_id", {
      count: "exact",
      head: true
    }).eq("household_id", hhId).eq("category", cat.id)]);
    if (exp.error) throw new Error(exp.error.message);
    if (bud.error) throw new Error(bud.error.message);
    const used = (exp.count || 0) + (bud.count || 0) > 0;
    if (cat.custom && !used && cat.rowId) {
      const {
        error
      } = await db.from("household_categories").delete().eq("id", cat.rowId);
      if (error) throw new Error(error.message);
      showToast(t("category_removed"));
      return;
    }
    await writeOverride(cat, {
      label: cat.label,
      icon: cat.custom ? cat.icon : null,
      active: false
    });
    showToast(used ? t("category_archived_used") : t("category_archived"));
  });
  const resetToDefault = cat => run(() => writeOverride(cat, {
    label: null,
    icon: null,
    active: cat.active
  }), t("category_reset"));
  const saveEdit = form => run(async () => {
    const label = form.label.trim();
    if (label.length < 2 || label.length > 30) throw new Error(t("category_name_invalid"));
    if (form.isNew) {
      const key = "custom_" + Math.random().toString(36).slice(2, 10);
      const {
        error
      } = await db.from("household_categories").insert({
        household_id: hhId,
        category_key: key,
        is_custom: true,
        label,
        icon: form.icon.trim() || "🏷️",
        active: form.active,
        sort_order: 100 + categories.rows.length,
        created_by: user.id
      });
      if (error) throw new Error(error.message);
    } else {
      // A built-in keeps its stable key; only the household's display
      // override changes, so historical expenses never need rewriting.
      await writeOverride(form.cat, {
        label: form.cat.custom ? label : label === t("cat_" + form.cat.id) ? null : label,
        icon: form.icon.trim(),
        active: form.active
      });
    }
  }, t("category_saved"));
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("categories_hint")), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), categories.all.map(c => /*#__PURE__*/React.createElement("div", {
    key: c.id,
    style: S.namesRow
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      opacity: c.active ? 1 : 0.5,
      display: "flex",
      alignItems: "center",
      gap: 8,
      minWidth: 0
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      fontSize: 18
    }
  }, c.icon), /*#__PURE__*/React.createElement("span", {
    style: {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap"
    }
  }, catLabel(c)), !c.active && /*#__PURE__*/React.createElement("span", {
    style: {
      fontSize: 11,
      color: "var(--muted)"
    }
  }, "· " + t("inactive"))), /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    disabled: busy,
    onClick: () => setEditing({
      cat: c,
      isNew: false,
      label: catLabel(c),
      icon: c.icon,
      active: c.active
    })
  }, t("edit")))), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 10
    },
    disabled: busy,
    onClick: () => setEditing({
      cat: null,
      isNew: true,
      label: "",
      icon: "🏷️",
      active: true
    })
  }, "＋ " + t("add_category")), editing && /*#__PURE__*/React.createElement(CategoryEditor, {
    form: editing,
    busy: busy,
    onChange: setEditing,
    onCancel: () => setEditing(null),
    onSave: () => saveEdit(editing),
    onToggle: () => toggle(editing.cat),
    onRemove: () => removeCategory(editing.cat),
    onReset: () => resetToDefault(editing.cat)
  }));
}

// ---------- Category edit modal ----------
function CategoryEditor({
  form,
  busy,
  onChange,
  onCancel,
  onSave,
  onToggle,
  onRemove,
  onReset
}) {
  const [confirmRemove, setConfirmRemove] = useState(false);
  const cat = form.cat;
  const set = (k, v) => onChange({
    ...form,
    [k]: v
  });
  return /*#__PURE__*/React.createElement("div", {
    style: S.modalWrap,
    onClick: onCancel
  }, /*#__PURE__*/React.createElement("div", {
    style: S.modalCard,
    onClick: e => e.stopPropagation()
  }, /*#__PURE__*/React.createElement("h2", {
    style: {
      ...S.pageTitle,
      marginTop: 0
    }
  }, form.isNew ? t("add_category") : t("edit_category")), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("category_name")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    value: form.label,
    maxLength: 30,
    placeholder: t("category_name_ph"),
    onChange: e => set("label", e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("category_icon")), /*#__PURE__*/React.createElement("input", {
    style: {
      ...S.input,
      width: 90,
      textAlign: "center",
      fontSize: 20
    },
    value: form.icon,
    maxLength: 4,
    onChange: e => set("icon", e.target.value)
  }), !form.isNew && /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("status")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(form.active ? S.segOn : {})
    },
    disabled: busy,
    onClick: () => {
      if (!form.active) onToggle();
    }
  }, t("active")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(!form.active ? S.segOn : {})
    },
    disabled: busy,
    onClick: () => {
      if (form.active) onToggle();
    }
  }, t("inactive")))), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: onSave
  }, busy ? t("saving") : t("save")), !form.isNew && cat && !cat.custom && cat.overridden && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 8
    },
    disabled: busy,
    onClick: onReset
  }, t("reset_default")), !form.isNew && confirmRemove ? /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8,
      marginTop: 8
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 0,
      flex: 1,
      width: "auto",
      background: "var(--danger)"
    },
    disabled: busy,
    onClick: onRemove
  }, t("remove")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 0,
      flex: 1,
      width: "auto"
    },
    onClick: () => setConfirmRemove(false)
  }, t("cancel"))) : !form.isNew && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 8,
      color: "var(--danger)",
      borderColor: "var(--danger)"
    },
    disabled: busy,
    onClick: () => setConfirmRemove(true)
  }, t("remove")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 8
    },
    onClick: onCancel
  }, t("cancel")), !form.isNew && /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("category_remove_hint"))));
}

// ---------- Shell for a signed-in user without a household ----------
function NoHousehold({
  user,
  profile,
  lang,
  onSetLang,
  themeMode,
  onSetTheme,
  onReload,
  onSignOut
}) {
  const [showSetup, setShowSetup] = useState(true);
  const [name, setName] = useState(profile.display_name || "");
  const [err, setErr] = useState(null);
  const saveName = async () => {
    const v = name.trim();
    if (v.length < 2 || v.length > 40) {
      setErr(t("name_invalid"));
      return;
    }
    const {
      error
    } = await db.from("profiles").update({
      display_name: v
    }).eq("id", user.id);
    if (error) {
      setErr(t("save_failed") + error.message);
      return;
    }
    setErr(null);
    onReload();
  };
  if (showSetup) return /*#__PURE__*/React.createElement(Onboard, {
    user: user,
    profile: profile,
    onDone: onReload,
    onSkip: () => setShowSetup(false)
  });
  return /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.appRoot,
      padding: "16px"
    }
  }, /*#__PURE__*/React.createElement("h2", {
    style: S.pageTitle
  }, t("settings")), /*#__PURE__*/React.createElement("div", {
    style: S.empty
  }, t("no_household_yet")), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), /*#__PURE__*/React.createElement("button", {
    style: S.primaryBtn,
    onClick: () => setShowSetup(true)
  }, t("set_up_household")), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("display_name")), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("input", {
    style: {
      ...S.input,
      flex: 1
    },
    value: name,
    maxLength: 40,
    onChange: e => setName(e.target.value)
  }), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 0,
      width: "auto",
      padding: "0 18px"
    },
    onClick: saveName
  }, t("save"))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("language")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, window.I18N.languages.map(l => /*#__PURE__*/React.createElement("button", {
    key: l,
    style: {
      ...S.segBtn,
      ...(lang === l ? S.segOn : {})
    },
    onClick: () => onSetLang(l)
  }, l.toUpperCase()))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("appearance")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, ["light", "dark", "system"].map(m => /*#__PURE__*/React.createElement("button", {
    key: m,
    style: {
      ...S.segBtn,
      ...(themeMode === m ? S.segOn : {})
    },
    onClick: () => onSetTheme(m)
  }, t("theme_" + m)))), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 24,
      color: "var(--danger)",
      borderColor: "var(--danger)"
    },
    onClick: onSignOut
  }, t("sign_out")));
}

// ---------- CSV import ----------
function parseImportCsv(text) {
  const lines = text.replace(/\r/g, "").split("\n").filter(l => l.trim().length);
  if (!lines.length) return [];
  const header = lines[0].split(",").map(h => h.trim());
  return lines.slice(1).map(line => {
    const cols = line.split(",");
    const row = {};
    header.forEach((h, i) => row[h] = (cols[i] || "").trim());
    return row;
  });
}
const VALID_KINDS = ["shared", "p0", "p1"];
function ImportExpenses({
  people,
  rates,
  onImport
}) {
  const [rows, setRows] = useState(null);
  const [fileName, setFileName] = useState("");
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const fileInputRef = useRef(null);
  const onFile = e => {
    const file = e.target.files[0];
    if (!file) return;
    setErr(null);
    setProgress(null);
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = parseImportCsv(String(reader.result));
        const invalid = [];
        const clean = parsed.map((r, i) => {
          const amount = parseFloat(r.amount);
          const category = isKnownCategory(r.category) ? r.category : null;
          const kind = VALID_KINDS.includes(r.kind) ? r.kind : null;
          const currency = CURRENCIES.includes(r.currency) ? r.currency : null;
          if (!r.date || !(amount > 0) || !currency || !category || !kind) invalid.push(i + 2);
          return {
            date: r.date,
            amount,
            currency,
            category,
            kind,
            payer: Number(r.payer) === 1 ? 1 : 0,
            note: r.note || ""
          };
        });
        if (invalid.length) {
          setErr(t("csv_invalid_rows", {
            lines: invalid.slice(0, 10).join(", ") + (invalid.length > 10 ? "…" : "")
          }));
          setRows(null);
          return;
        }
        setRows(clean);
      } catch (e2) {
        setErr(t("csv_read_error") + e2.message);
        setRows(null);
      }
    };
    reader.readAsText(file);
  };
  const totalEur = rows ? rows.reduce((s, r) => s + toEUR(r.amount, r.currency, rates), 0) : 0;
  const byCategory = {};
  if (rows) rows.forEach(r => {
    byCategory[r.category] = (byCategory[r.category] || 0) + 1;
  });
  const runImport = async () => {
    setBusy(true);
    setErr(null);
    try {
      await onImport(rows, (done, total) => setProgress({
        done,
        total
      }));
      setRows(null);
      setFileName("");
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (e2) {
      setErr(e2.message);
    } finally {
      setBusy(false);
    }
  };
  return /*#__PURE__*/React.createElement("div", {
    style: {
      marginTop: 20,
      paddingTop: 16,
      borderTop: "1px solid var(--line)"
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("import_csv")), /*#__PURE__*/React.createElement("input", {
    ref: fileInputRef,
    type: "file",
    accept: ".csv",
    onChange: onFile
  }), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), rows && /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, rows.length, t("rows_in"), fileName, t("total_approx"), fmt(totalEur, "EUR"), " · ", Object.entries(byCategory).map(([c, n]) => `${catLabel(c)}: ${n}`).join(", ")), rows && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 8,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: runImport
  }, busy ? progress ? t("importing", {
    done: progress.done,
    total: progress.total
  }) : t("importing_short") : t("import_n", {
    n: rows.length
  })));
}

// ---------- Grocery list ----------
function GroceryList({
  hhId,
  user
}) {
  const [items, setItems] = useState([]);
  const [text, setText] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [err, setErr] = useState(null);
  const load = useCallback(async () => {
    const {
      data,
      error
    } = await db.from("groceries").select("*").eq("household_id", hhId).order("created_at");
    if (error) {
      setErr(error.message);
      return;
    }
    setErr(null);
    if (data) setItems(data);
  }, [hhId]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    const ch = db.channel("groceries-" + hhId).on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "groceries",
      filter: `household_id=eq.${hhId}`
    }, load).subscribe();
    return () => db.removeChannel(ch);
  }, [hhId, load]);
  const add = async () => {
    const name = text.trim();
    if (!name) return;
    setText("");
    const tmpId = "tmp-" + Date.now();
    setItems(cur => [...cur, {
      id: tmpId,
      name,
      done: false
    }]);
    const {
      error
    } = await db.from("groceries").insert({
      household_id: hhId,
      name,
      created_by: user.id
    });
    if (error) {
      setErr(t("grocery_save_failed") + error.message);
      setItems(cur => cur.filter(i => i.id !== tmpId));
      setText(name);
      return;
    }
    load();
  };
  const toggle = async item => {
    setItems(cur => cur.map(i => i.id === item.id ? {
      ...i,
      done: !i.done
    } : i));
    await db.from("groceries").update({
      done: !item.done
    }).eq("id", item.id);
  };
  const remove = async id => {
    setItems(cur => cur.filter(i => i.id !== id));
    await db.from("groceries").delete().eq("id", id);
  };
  const clearAll = async () => {
    setConfirmClear(false);
    setItems([]);
    await db.from("groceries").delete().eq("household_id", hhId);
  };
  const remaining = items.filter(i => !i.done).length;
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("h2", {
    style: S.pageTitle
  }, t("grocery_list"), items.length > 0 && /*#__PURE__*/React.createElement("span", {
    style: {
      fontWeight: 400,
      fontSize: 14,
      color: "var(--muted)"
    }
  }, " · ", t("to_get", {
    n: remaining
  }))), /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("input", {
    style: {
      ...S.input,
      flex: 1
    },
    placeholder: t("grocery_ph"),
    value: text,
    maxLength: 80,
    onChange: e => setText(e.target.value),
    onKeyDown: e => {
      if (e.key === "Enter") add();
    }
  }), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      width: "auto",
      marginTop: 0,
      padding: "0 20px"
    },
    onClick: add
  }, t("add"))), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err, /*#__PURE__*/React.createElement("br", null), err.includes("does not exist") && t("groceries_missing_table")), /*#__PURE__*/React.createElement("div", {
    style: {
      marginTop: 14
    }
  }, items.length === 0 && /*#__PURE__*/React.createElement("div", {
    style: S.empty
  }, t("list_empty"), /*#__PURE__*/React.createElement("br", null), t("list_empty_hint")), items.map(item => /*#__PURE__*/React.createElement("div", {
    key: item.id,
    style: {
      ...S.expRow,
      opacity: item.done ? 0.55 : 1
    }
  }, /*#__PURE__*/React.createElement("button", {
    onClick: () => toggle(item),
    style: {
      width: 26,
      height: 26,
      borderRadius: "50%",
      border: item.done ? "2px solid var(--green)" : "2px solid var(--line)",
      background: item.done ? "var(--green)" : "transparent",
      color: "var(--on-accent)",
      fontSize: 14,
      fontWeight: 700,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer",
      flexShrink: 0,
      padding: 0
    }
  }, item.done ? "✓" : ""), /*#__PURE__*/React.createElement("div", {
    style: {
      flex: 1,
      minWidth: 0,
      fontSize: 15,
      textDecoration: item.done ? "line-through" : "none",
      color: item.done ? "var(--muted)" : "var(--ink)",
      overflowWrap: "break-word"
    }
  }, item.name), /*#__PURE__*/React.createElement("button", {
    style: S.delBtn,
    onClick: () => remove(item.id)
  }, "×")))), items.length > 0 && (confirmClear ? /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8,
      marginTop: 16
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 0,
      flex: 1,
      width: "auto",
      background: "var(--danger)"
    },
    onClick: clearAll
  }, t("clear_confirm")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 0,
      flex: 1,
      width: "auto"
    },
    onClick: () => setConfirmClear(false)
  }, t("cancel"))) : /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 16,
      color: "var(--danger)",
      borderColor: "var(--danger)"
    },
    onClick: () => setConfirmClear(true)
  }, t("clear_list"))));
}
// ---------- Calendar helpers ----------
const startOfDay = d => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};
const endOfDay = d => {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
};
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
const addMonthsD = (d, n) => {
  const x = new Date(d);
  x.setDate(1);
  x.setMonth(x.getMonth() + n);
  return x;
};
const ymdLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const hhmmLocal = d => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
// Weeks run Monday -> Sunday.
const startOfWeek = d => {
  const x = startOfDay(d);
  return addDays(x, -((x.getDay() + 6) % 7));
};
const toLocalInput = d => `${ymdLocal(d)}T${hhmmLocal(d)}`;
const fromLocalInput = v => new Date(v);
const sameYmd = (a, b) => ymdLocal(a) === ymdLocal(b);
const eventColor = (e, colors) => colorForKind(e.kind, colors);
const ownerName = (e, people) => e.kind === "shared" ? t("shared") : e.kind === "p0" ? people[0] : people[1];

// 0 = Sunday ... 6 = Saturday, same convention as Date#getDay().
const isWeekendDate = d => {
  const dow = d.getDay();
  return dow === 0 || dow === 6;
};

// Expands recurring events into concrete occurrences inside [from, to].
// Guarded so a malformed rule can never loop away. "weekday" is its own
// recurrence rule (conceptually BYDAY=MO,TU,WE,TH,FR): it advances one day
// at a time like "daily", but Saturday/Sunday are never emitted as
// occurrences - this is a real exclusion in the rule itself, not "daily"
// with weekends hidden afterwards, so every consumer (rendering, badges,
// ICS export) sees the same skipped dates.
function expandEvents(rows, from, to) {
  const out = [];
  rows.forEach(e => {
    const s = new Date(e.starts_at);
    const en = new Date(e.ends_at);
    const dur = Math.max(0, en.getTime() - s.getTime());
    if (e.recurrence === "none") {
      if (en >= from && s <= to) out.push({
        ...e,
        _start: s,
        _end: en
      });
      return;
    }
    const until = e.recurrence_until ? endOfDay(new Date(e.recurrence_until + "T00:00:00")) : null;
    let cur = new Date(s);
    let guard = 0;
    while (cur <= to && guard++ < 500) {
      if (until && cur > until) break;
      const cEnd = new Date(cur.getTime() + dur);
      const skipsWeekend = e.recurrence === "weekday" && isWeekendDate(cur);
      if (!skipsWeekend && cEnd >= from) out.push({
        ...e,
        _start: new Date(cur),
        _end: cEnd,
        _recurring: true
      });
      if (e.recurrence === "daily" || e.recurrence === "weekday") cur = addDays(cur, 1);else if (e.recurrence === "weekly") cur = addDays(cur, 7);else if (e.recurrence === "biweekly") cur = addDays(cur, 14);else if (e.recurrence === "monthly") {
        const n = new Date(cur);
        n.setMonth(n.getMonth() + 1);
        cur = n;
      } else if (e.recurrence === "yearly") {
        const n = new Date(cur);
        n.setFullYear(n.getFullYear() + 1);
        cur = n;
      } else break;
    }
  });
  return out.sort((a, b) => a._start - b._start);
}
const eventsOnDay = (list, day) => list.filter(e => {
  const ds = startOfDay(day);
  const de = endOfDay(day);
  return e._start <= de && e._end >= ds;
});

// ---------- Calendar ----------
function Calendar({
  hhId,
  user,
  profile,
  people,
  colors,
  showToast
}) {
  const [view, setView] = useState("month");
  const [cursor, setCursor] = useState(() => new Date());
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState(null);
  const [modal, setModal] = useState(null);
  const mySlot = profile && (profile.slot === 0 || profile.slot === 1) ? profile.slot : 0;

  // Visible range for the current view.
  let from, to;
  if (view === "month") {
    from = startOfWeek(new Date(cursor.getFullYear(), cursor.getMonth(), 1));
    to = endOfDay(addDays(from, 41));
  } else if (view === "week") {
    from = startOfWeek(cursor);
    to = endOfDay(addDays(from, 6));
  } else {
    from = startOfDay(cursor);
    to = endOfDay(cursor);
  }
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  const load = useCallback(async () => {
    setLoading(true);
    // Fetch anything overlapping the range, plus every recurring series
    // (its parent row may start long before the visible window).
    const {
      data,
      error
    } = await db.from("calendar_events").select("*").eq("household_id", hhId).or(`recurrence.neq.none,and(ends_at.gte.${fromIso},starts_at.lte.${toIso})`).order("starts_at");
    setLoading(false);
    if (error) {
      setErr(error.message);
      return;
    }
    setErr(null);
    setRows(data || []);
  }, [hhId, fromIso, toIso]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    const ch = db.channel("cal-" + hhId).on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "calendar_events",
      filter: `household_id=eq.${hhId}`
    }, load).subscribe();
    return () => db.removeChannel(ch);
  }, [hhId, load]);
  const events = expandEvents(rows, from, to);
  const canEdit = e => e.created_by === user.id || e.kind === "shared";
  const saveEvent = async form => {
    const payload = {
      household_id: hhId,
      title: form.title.trim(),
      description: form.description.trim() || null,
      location: form.location.trim() || null,
      starts_at: form.startsAt,
      ends_at: form.endsAt,
      all_day: form.allDay,
      kind: form.kind,
      recurrence: form.recurrence,
      recurrence_until: form.recurrenceUntil || null
    };
    if (form.id) {
      const {
        error
      } = await db.from("calendar_events").update(payload).eq("id", form.id);
      if (error) throw new Error(error.message);
      showToast(t("event_updated"));
    } else {
      payload.created_by = user.id;
      const {
        error
      } = await db.from("calendar_events").insert(payload);
      if (error) throw new Error(error.message);
      showToast(t("event_saved"));
    }
    setModal(null);
    load();
  };
  const deleteEvent = async id => {
    const {
      error
    } = await db.from("calendar_events").delete().eq("id", id);
    if (error) {
      showToast(t("save_failed") + error.message);
      return;
    }
    showToast(t("event_deleted"));
    setModal(null);
    load();
  };
  const shift = n => {
    if (view === "month") setCursor(addMonthsD(cursor, n));else if (view === "week") setCursor(addDays(cursor, 7 * n));else setCursor(addDays(cursor, n));
  };
  const headerLabel = () => {
    if (view === "month") return `${monthName(cursor.getMonth())} ${cursor.getFullYear()}`;
    if (view === "week") {
      const ws = startOfWeek(cursor);
      const we = addDays(ws, 6);
      return `${ws.getDate()} ${monthName(ws.getMonth()).slice(0, 3)} – ${we.getDate()} ${monthName(we.getMonth()).slice(0, 3)}`;
    }
    return `${window.I18N.weekdays()[(cursor.getDay() + 6) % 7]} ${cursor.getDate()} ${monthName(cursor.getMonth())}`;
  };
  const openNew = day => {
    const base = day ? new Date(day) : new Date();
    if (!day) base.setMinutes(0, 0, 0);else base.setHours(9, 0, 0, 0);
    const end = new Date(base.getTime() + 60 * 60 * 1000);
    setModal({
      mode: "edit",
      form: {
        id: null,
        title: "",
        description: "",
        location: "",
        startsAt: base.toISOString(),
        endsAt: end.toISOString(),
        allDay: false,
        kind: "shared",
        recurrence: "none",
        recurrenceUntil: ""
      }
    });
  };
  return /*#__PURE__*/React.createElement("div", null, /*#__PURE__*/React.createElement("div", {
    style: S.calNav
  }, /*#__PURE__*/React.createElement("button", {
    style: S.iconBtn,
    onClick: () => shift(-1),
    "aria-label": "previous"
  }, "‹"), /*#__PURE__*/React.createElement("div", {
    style: {
      fontWeight: 600,
      fontSize: 16,
      textAlign: "center",
      flex: 1
    }
  }, headerLabel()), /*#__PURE__*/React.createElement("button", {
    style: S.iconBtn,
    onClick: () => shift(1),
    "aria-label": "next"
  }, "›")), /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.chipRow,
      justifyContent: "space-between"
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 6
    }
  }, ["month", "week", "day"].map(v => /*#__PURE__*/React.createElement("button", {
    key: v,
    style: {
      ...S.chip,
      ...(view === v ? S.chipOn : {})
    },
    onClick: () => setView(v)
  }, t("view_" + v)))), /*#__PURE__*/React.createElement("button", {
    style: S.chip,
    onClick: () => setCursor(new Date())
  }, t("today"))), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, t("events_load_failed"), err, /*#__PURE__*/React.createElement("br", null), (err.includes("does not exist") || err.includes("schema cache")) && t("calendar_missing_table")), loading && !rows.length ? /*#__PURE__*/React.createElement("div", {
    style: S.empty
  }, t("loading_events")) : view === "month" ? /*#__PURE__*/React.createElement(MonthGrid, {
    from: from,
    cursor: cursor,
    events: events,
    people: people,
    colors: colors,
    onDay: d => {
      setCursor(d);
      setView("day");
    },
    onEvent: e => setModal({
      mode: "view",
      event: e
    })
  }) : /*#__PURE__*/React.createElement(AgendaView, {
    view: view,
    from: from,
    events: events,
    people: people,
    colors: colors,
    onEvent: e => setModal({
      mode: "view",
      event: e
    })
  }), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 16
    },
    onClick: () => openNew(view === "day" ? cursor : null)
  }, "＋ " + t("add_event")), modal && modal.mode === "view" && /*#__PURE__*/React.createElement(EventDetail, {
    event: modal.event,
    people: people,
    colors: colors,
    canEdit: canEdit(modal.event),
    onClose: () => setModal(null),
    onEdit: () => setModal({
      mode: "edit",
      form: {
        id: modal.event.id,
        title: modal.event.title,
        description: modal.event.description || "",
        location: modal.event.location || "",
        startsAt: modal.event.starts_at,
        endsAt: modal.event.ends_at,
        allDay: modal.event.all_day,
        kind: modal.event.kind,
        recurrence: modal.event.recurrence,
        recurrenceUntil: modal.event.recurrence_until || ""
      }
    }),
    onDelete: () => deleteEvent(modal.event.id)
  }), modal && modal.mode === "edit" && /*#__PURE__*/React.createElement(EventForm, {
    initial: modal.form,
    people: people,
    mySlot: mySlot,
    onCancel: () => setModal(null),
    onSave: saveEvent
  }));
}

// ---------- Month grid ----------
function MonthGrid({
  from,
  cursor,
  events,
  people,
  colors,
  onDay,
  onEvent
}) {
  const today = new Date();
  const cells = [];
  for (let i = 0; i < 42; i++) cells.push(addDays(from, i));
  return /*#__PURE__*/React.createElement("div", {
    style: S.calCard
  }, /*#__PURE__*/React.createElement("div", {
    style: S.calWeekHead
  }, window.I18N.weekdays().map(w => /*#__PURE__*/React.createElement("div", {
    key: w,
    style: S.calWeekDay
  }, w))), /*#__PURE__*/React.createElement("div", {
    style: S.calGrid
  }, cells.map((d, i) => {
    const inMonth = d.getMonth() === cursor.getMonth();
    const isToday = sameYmd(d, today);
    const dayEvents = eventsOnDay(events, d);
    return /*#__PURE__*/React.createElement("button", {
      key: i,
      style: {
        ...S.calCell,
        opacity: inMonth ? 1 : 0.38
      },
      onClick: () => onDay(d)
    }, /*#__PURE__*/React.createElement("span", {
      style: isToday ? S.calDayNumToday : S.calDayNum
    }, d.getDate()), /*#__PURE__*/React.createElement("span", {
      style: S.calChips
    }, dayEvents.slice(0, 2).map((e, j) => /*#__PURE__*/React.createElement("span", {
      key: j,
      style: {
        ...S.calChip,
        background: eventColor(e, colors)
      },
      onClick: ev => {
        ev.stopPropagation();
        onEvent(e);
      }
    }, e.all_day ? e.title : `${hhmmLocal(e._start)} ${e.title}`)), dayEvents.length > 2 && /*#__PURE__*/React.createElement("span", {
      style: S.calMore
    }, "+", dayEvents.length - 2)));
  })));
}

// ---------- Week / day agenda ----------
function AgendaView({
  view,
  from,
  events,
  people,
  colors,
  onEvent
}) {
  const days = [];
  const count = view === "week" ? 7 : 1;
  for (let i = 0; i < count; i++) days.push(addDays(from, i));
  const today = new Date();
  const anyEvents = events.length > 0;
  if (!anyEvents) return /*#__PURE__*/React.createElement("div", {
    style: S.empty
  }, view === "week" ? t("no_events_week") : t("no_events_day"));
  return /*#__PURE__*/React.createElement("div", null, days.map((d, i) => {
    const dayEvents = eventsOnDay(events, d);
    if (view === "week" && !dayEvents.length) return null;
    return /*#__PURE__*/React.createElement("div", {
      key: i,
      style: {
        marginBottom: 10
      }
    }, view === "week" && /*#__PURE__*/React.createElement("div", {
      style: S.dayLabel
    }, window.I18N.weekdays()[(d.getDay() + 6) % 7], " ", d.getDate(), sameYmd(d, today) ? " · " + t("today") : ""), dayEvents.length === 0 ? /*#__PURE__*/React.createElement("div", {
      style: S.empty
    }, t("no_events_day")) : dayEvents.map((e, j) => /*#__PURE__*/React.createElement("button", {
      key: j,
      style: S.calRow,
      onClick: () => onEvent(e)
    }, /*#__PURE__*/React.createElement("span", {
      style: {
        ...S.calRowBar,
        background: eventColor(e, colors)
      }
    }), /*#__PURE__*/React.createElement("span", {
      style: {
        flex: 1,
        minWidth: 0,
        textAlign: "left"
      }
    }, /*#__PURE__*/React.createElement("span", {
      style: S.calRowTitle
    }, e.title), /*#__PURE__*/React.createElement("span", {
      style: S.calRowSub
    }, e.all_day ? t("all_day") : `${hhmmLocal(e._start)} – ${hhmmLocal(e._end)}`, " · ", ownerName(e, people), e.location ? " · " + e.location : "")))));
  }));
}

// ---------- Event detail modal ----------
function EventDetail({
  event,
  people,
  colors,
  canEdit,
  onClose,
  onEdit,
  onDelete
}) {
  const [confirm, setConfirm] = useState(false);
  const owner = ownerName(event, people);
  return /*#__PURE__*/React.createElement("div", {
    style: S.modalWrap,
    onClick: onClose
  }, /*#__PURE__*/React.createElement("div", {
    style: S.modalCard,
    onClick: e => e.stopPropagation()
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      alignItems: "center",
      gap: 8
    }
  }, /*#__PURE__*/React.createElement("span", {
    style: {
      width: 12,
      height: 12,
      borderRadius: 4,
      background: eventColor(event, colors),
      flexShrink: 0
    }
  }), /*#__PURE__*/React.createElement("h2", {
    style: {
      ...S.pageTitle,
      margin: 0,
      flex: 1
    }
  }, event.title)), /*#__PURE__*/React.createElement("div", {
    style: S.modalMeta
  }, event.all_day ? `${ymdLocal(event._start)} · ${t("all_day")}` : `${ymdLocal(event._start)} · ${hhmmLocal(event._start)} – ${hhmmLocal(event._end)}`), event.location && /*#__PURE__*/React.createElement("div", {
    style: S.modalMeta
  }, "📍 ", event.location), /*#__PURE__*/React.createElement("div", {
    style: S.modalMeta
  }, "👤 ", owner, event._recurring ? " · " + t("recurring_badge") : ""), event.description && /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.modalMeta,
      whiteSpace: "pre-wrap",
      marginTop: 10,
      color: "var(--ink)"
    }
  }, event.description), !canEdit && /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("readonly_event", {
    name: event.kind === "p0" ? people[0] : people[1]
  })), confirm ? /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8,
      marginTop: 16
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 0,
      flex: 1,
      width: "auto",
      background: "var(--danger)"
    },
    onClick: onDelete
  }, t("delete_event")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 0,
      flex: 1,
      width: "auto"
    },
    onClick: () => setConfirm(false)
  }, t("cancel"))) : /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 8,
      marginTop: 16
    }
  }, canEdit && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      marginTop: 0,
      flex: 1,
      width: "auto"
    },
    onClick: onEdit
  }, t("edit")), canEdit && /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 0,
      flex: 1,
      width: "auto",
      color: "var(--danger)",
      borderColor: "var(--danger)"
    },
    onClick: () => setConfirm(true)
  }, t("delete")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 0,
      flex: canEdit ? 0 : 1,
      width: "auto"
    },
    onClick: onClose
  }, t("close")))));
}

// ---------- Event create/edit form ----------
function EventForm({
  initial,
  people,
  mySlot,
  onCancel,
  onSave
}) {
  const [f, setF] = useState(() => ({
    ...initial,
    startsAt: toLocalInput(new Date(initial.startsAt)),
    endsAt: toLocalInput(new Date(initial.endsAt))
  }));
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF(cur => ({
    ...cur,
    [k]: v
  }));
  const submit = async () => {
    if (!f.title.trim()) return setErr(t("event_title_required"));
    const s = fromLocalInput(f.allDay ? f.startsAt.slice(0, 10) + "T00:00" : f.startsAt);
    const e = f.allDay ? endOfDay(fromLocalInput(f.endsAt.slice(0, 10) + "T00:00")) : fromLocalInput(f.endsAt);
    if (isNaN(s) || isNaN(e)) return setErr(t("event_end_before_start"));
    if (e < s) return setErr(t("event_end_before_start"));
    setErr(null);
    setBusy(true);
    try {
      await onSave({
        ...f,
        title: f.title,
        startsAt: s.toISOString(),
        endsAt: e.toISOString()
      });
    } catch (e2) {
      setErr(t("save_failed") + (e2.message || String(e2)));
      setBusy(false);
    }
  };
  const dtType = f.allDay ? "date" : "datetime-local";
  const dtVal = v => f.allDay ? v.slice(0, 10) : v;
  return /*#__PURE__*/React.createElement("div", {
    style: S.modalWrap,
    onClick: onCancel
  }, /*#__PURE__*/React.createElement("div", {
    style: S.modalCard,
    onClick: e => e.stopPropagation()
  }, /*#__PURE__*/React.createElement("h2", {
    style: {
      ...S.pageTitle,
      marginTop: 0
    }
  }, f.id ? t("edit_event") : t("new_event")), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("event_title")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    value: f.title,
    maxLength: 120,
    placeholder: t("event_title_ph"),
    onChange: e => set("title", e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("belongs_to")), /*#__PURE__*/React.createElement("div", {
    style: S.segWide
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(f.kind === "shared" ? S.segOn : {})
    },
    onClick: () => set("kind", "shared")
  }, t("shared")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(f.kind === "p0" ? S.segOnA : {})
    },
    onClick: () => set("kind", "p0")
  }, people[0]), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.segBtn,
      ...(f.kind === "p1" ? S.segOnB : {})
    },
    onClick: () => set("kind", "p1")
  }, people[1])), /*#__PURE__*/React.createElement("label", {
    style: S.switchRow
  }, /*#__PURE__*/React.createElement("input", {
    type: "checkbox",
    checked: f.allDay,
    onChange: e => set("allDay", e.target.checked)
  }), /*#__PURE__*/React.createElement("span", null, t("all_day"))), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("starts")), /*#__PURE__*/React.createElement("input", {
    type: dtType,
    style: S.input,
    value: dtVal(f.startsAt),
    onChange: e => set("startsAt", f.allDay ? e.target.value + "T00:00" : e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("ends")), /*#__PURE__*/React.createElement("input", {
    type: dtType,
    style: S.input,
    value: dtVal(f.endsAt),
    onChange: e => set("endsAt", f.allDay ? e.target.value + "T00:00" : e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("event_location")), /*#__PURE__*/React.createElement("input", {
    style: S.input,
    value: f.location,
    maxLength: 120,
    placeholder: t("event_location_ph"),
    onChange: e => set("location", e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("event_desc")), /*#__PURE__*/React.createElement("textarea", {
    style: {
      ...S.input,
      minHeight: 70,
      resize: "vertical"
    },
    value: f.description,
    maxLength: 500,
    placeholder: t("event_desc_ph"),
    onChange: e => set("description", e.target.value)
  }), /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("repeats")), /*#__PURE__*/React.createElement("select", {
    style: S.input,
    value: f.recurrence,
    onChange: e => set("recurrence", e.target.value)
  }, ["none", "daily", "weekday", "weekly", "biweekly", "monthly", "yearly"].map(r => /*#__PURE__*/React.createElement("option", {
    key: r,
    value: r
  }, t("repeat_" + r)))), f.recurrence !== "none" && /*#__PURE__*/React.createElement(React.Fragment, null, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("repeat_until")), /*#__PURE__*/React.createElement("input", {
    type: "date",
    style: S.input,
    value: f.recurrenceUntil,
    onChange: e => set("recurrenceUntil", e.target.value)
  })), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.primaryBtn,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: submit
  }, busy ? t("saving") : t("save_event")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 8
    },
    onClick: onCancel
  }, t("cancel"))));
}

// ---------- ICS export (RFC 5545) ----------
const icsEscape = v => String(v == null ? "" : v).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const icsFold = line => {
  // RFC 5545 caps content lines at 75 octets; continuations start with a space.
  const out = [];
  let s = line;
  while (s.length > 73) {
    out.push(s.slice(0, 73));
    s = " " + s.slice(73);
  }
  out.push(s);
  return out.join("\r\n");
};
const icsStamp = d => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const icsDay = d => ymdLocal(d).replace(/-/g, "");
const icsRule = e => {
  const map = {
    daily: "FREQ=DAILY",
    weekday: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
    weekly: "FREQ=WEEKLY",
    biweekly: "FREQ=WEEKLY;INTERVAL=2",
    monthly: "FREQ=MONTHLY",
    yearly: "FREQ=YEARLY"
  };
  const base = map[e.recurrence];
  if (!base) return null;
  if (!e.recurrence_until) return base;
  return `${base};UNTIL=${icsDay(new Date(e.recurrence_until + "T00:00:00"))}T235959Z`;
};
function buildIcs(rows, people) {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//OurSpending//Shared Calendar//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:OurSpending"];
  rows.forEach(e => {
    const s = new Date(e.starts_at);
    const en = new Date(e.ends_at);
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${e.id}@ourspending`);
    lines.push(`DTSTAMP:${icsStamp(new Date())}`);
    if (e.all_day) {
      lines.push(`DTSTART;VALUE=DATE:${icsDay(s)}`);
      lines.push(`DTEND;VALUE=DATE:${icsDay(addDays(en, 1))}`);
    } else {
      lines.push(`DTSTART:${icsStamp(s)}`);
      lines.push(`DTEND:${icsStamp(en)}`);
    }
    lines.push(icsFold(`SUMMARY:${icsEscape(e.title)}`));
    if (e.description) lines.push(icsFold(`DESCRIPTION:${icsEscape(e.description)}`));
    if (e.location) lines.push(icsFold(`LOCATION:${icsEscape(e.location)}`));
    const owner = e.kind === "shared" ? "Shared" : e.kind === "p0" ? people[0] : people[1];
    lines.push(icsFold(`CATEGORIES:${icsEscape(owner)}`));
    const rule = icsRule(e);
    if (rule) lines.push(`RRULE:${rule}`);
    lines.push("END:VEVENT");
  });
  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}

// ---------- Calendar connections (Settings) ----------
// Providers needing OAuth are listed but stay disabled until server-side
// credentials exist — see supabase/CALENDAR_SETUP.md. Nothing is faked.
const OAUTH_PROVIDERS = ["google", "apple", "outlook"];
function CalendarSync({
  hhId,
  user,
  people,
  showToast
}) {
  const [conns, setConns] = useState([]);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState(null);
  const [confirmId, setConfirmId] = useState(null);
  const load = useCallback(async () => {
    const {
      data,
      error
    } = await db.from("calendar_connections").select("*").eq("user_id", user.id);
    if (error) {
      setErr(error.message);
      return;
    }
    setErr(null);
    setConns(data || []);
  }, [user.id]);
  useEffect(() => {
    load();
  }, [load]);
  const exportIcs = async () => {
    setBusy(true);
    setInfo(null);
    try {
      const {
        data,
        error
      } = await db.from("calendar_events").select("*").eq("household_id", hhId).order("starts_at");
      if (error) throw new Error(error.message);
      if (!data || !data.length) {
        showToast(t("ics_nothing"));
        return;
      }
      const blob = new Blob([buildIcs(data, people)], {
        type: "text/calendar;charset=utf-8"
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "ourspending.ics";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(t("ics_downloaded"));
    } catch (e2) {
      setErr(e2.message || String(e2));
    } finally {
      setBusy(false);
    }
  };
  const disconnect = async id => {
    setConfirmId(null);
    const {
      error
    } = await db.from("calendar_connections").delete().eq("id", id);
    if (error) {
      setErr(error.message);
      return;
    }
    showToast(t("connection_removed"));
    load();
  };
  return /*#__PURE__*/React.createElement("div", {
    style: {
      marginTop: 20,
      paddingTop: 16,
      borderTop: "1px solid var(--line)"
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: S.fieldLabel
  }, t("calendar_sync")), err && /*#__PURE__*/React.createElement("div", {
    style: S.errBox
  }, err), conns.length > 0 && /*#__PURE__*/React.createElement("div", {
    style: {
      marginBottom: 10
    }
  }, conns.map(c => /*#__PURE__*/React.createElement("div", {
    key: c.id,
    style: S.syncRow
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      flex: 1,
      minWidth: 0
    }
  }, /*#__PURE__*/React.createElement("div", {
    style: S.expTitle
  }, t("provider_" + c.provider)), /*#__PURE__*/React.createElement("div", {
    style: S.expSub
  }, t("sync_status_" + c.sync_status), c.last_synced_at ? " · " + t("last_synced") + timeAgo(c.last_synced_at) : "")), confirmId === c.id ? /*#__PURE__*/React.createElement("div", {
    style: {
      display: "flex",
      gap: 4
    }
  }, /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.miniBtn,
      ...S.miniDanger
    },
    onClick: () => disconnect(c.id)
  }, t("disconnect")), /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    onClick: () => setConfirmId(null)
  }, t("no"))) : /*#__PURE__*/React.createElement("button", {
    style: S.miniBtn,
    onClick: () => setConfirmId(c.id)
  }, t("disconnect"))))), conns.length === 0 && /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("no_connections")), /*#__PURE__*/React.createElement("button", {
    style: {
      ...S.ghostBtn,
      marginTop: 8,
      opacity: busy ? 0.6 : 1
    },
    disabled: busy,
    onClick: exportIcs
  }, "📅 " + t("export_ics")), /*#__PURE__*/React.createElement("div", {
    style: S.privacyNote
  }, t("export_ics_hint")), /*#__PURE__*/React.createElement("div", {
    style: {
      ...S.chipRow,
      marginTop: 10
    }
  }, OAUTH_PROVIDERS.map(p => /*#__PURE__*/React.createElement("button", {
    key: p,
    style: {
      ...S.chip,
      opacity: 0.65
    },
    onClick: () => setInfo(p)
  }, t("provider_" + p), " · ", t("setup_required")))), info && /*#__PURE__*/React.createElement("div", {
    style: S.okBox
  }, t("provider_" + info), ": ", t("setup_required_hint")));
}

function Bar({
  spent,
  budget
}) {
  const pct = budget > 0 ? Math.min(spent / budget * 100, 100) : 0;
  const color = spent > budget ? "var(--danger)" : spent >= budget * 0.8 ? "var(--warn)" : "var(--green)";
  return /*#__PURE__*/React.createElement("div", {
    style: S.barTrack
  }, /*#__PURE__*/React.createElement("div", {
    style: {
      height: "100%",
      borderRadius: 6,
      width: pct + "%",
      background: color,
      transition: "width .4s"
    }
  }));
}

// ============================================================
//  STYLES
// ============================================================
const S = {
  appRoot: {
    minHeight: "100vh",
    background: "var(--bg)",
    color: "var(--ink)",
    maxWidth: 480,
    margin: "0 auto",
    paddingBottom: 84
  },
  authWrap: {
    minHeight: "100vh",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 24,
    padding: 16
  },
  authCard: {
    background: "var(--card)",
    border: "1px solid var(--line)",
    borderTop: "3px solid var(--green)",
    borderRadius: 18,
    padding: 24,
    width: "100%",
    maxWidth: 400
  },
  brandBig: {
    fontSize: 22,
    display: "flex",
    alignItems: "center",
    gap: 8,
    fontWeight: 700
  },
  brand: {
    fontSize: 17,
    display: "flex",
    alignItems: "center",
    gap: 8
  },
  brandMark: {
    width: 12,
    height: 12,
    borderRadius: "3px 12px 3px 12px",
    background: "var(--green)",
    display: "inline-block"
  },
  topbar: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "14px 16px 6px"
  },
  iconBtn: {
    border: "1px solid var(--line)",
    background: "var(--card)",
    color: "var(--ink)",
    width: 34,
    height: 34,
    borderRadius: 10,
    fontSize: 17,
    cursor: "pointer"
  },
  curSwitch: {
    display: "flex",
    border: "1px solid var(--line)",
    borderRadius: 10,
    overflow: "hidden",
    background: "var(--card)"
  },
  curBtn: {
    border: "none",
    background: "none",
    padding: "8px 10px",
    fontSize: 13,
    fontWeight: 700,
    color: "var(--muted)",
    cursor: "pointer"
  },
  curOn: {
    background: "var(--green)",
    color: "var(--on-accent)"
  },
  ratesLine: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "0 16px 6px",
    fontSize: 12,
    color: "var(--muted)"
  },
  linkBtn: {
    border: "none",
    background: "none",
    color: "var(--green)",
    fontSize: 12,
    fontWeight: 700,
    cursor: "pointer",
    textDecoration: "underline"
  },
  pageTitle: {
    fontSize: 20,
    fontWeight: 700,
    margin: "10px 0 14px"
  },
  monthNav: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    margin: "4px 0 12px"
  },
  hero: {
    background: "var(--card)",
    border: "1px solid var(--line)",
    borderTop: "3px solid var(--green)",
    borderRadius: 16,
    padding: 16,
    marginBottom: 14
  },
  heroLabel: {
    fontSize: 12,
    color: "var(--muted)",
    textTransform: "uppercase",
    letterSpacing: 0.6
  },
  heroAmount: {
    fontSize: 32,
    fontWeight: 800,
    letterSpacing: -1,
    margin: "2px 0 12px"
  },
  splitBar: {
    height: 8,
    borderRadius: 6,
    background: "var(--line)",
    overflow: "hidden",
    display: "flex"
  },
  splitLegend: {
    display: "flex",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: "4px 10px",
    fontSize: 12,
    color: "var(--muted)",
    marginTop: 8
  },
  sharedPaid: {
    fontSize: 12,
    color: "var(--muted)",
    marginTop: 8,
    borderTop: "1px dashed var(--line)",
    paddingTop: 8
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: "50%",
    display: "inline-block",
    marginRight: 5
  },
  chipRow: {
    display: "flex",
    gap: 6,
    overflowX: "auto",
    paddingBottom: 8
  },
  chip: {
    border: "1px solid var(--line)",
    background: "var(--card)",
    color: "var(--ink)",
    borderRadius: 999,
    padding: "6px 12px",
    fontSize: 13,
    whiteSpace: "nowrap",
    cursor: "pointer"
  },
  chipOn: {
    background: "var(--green)",
    // The `border` shorthand, not borderColor. S.chip sets the shorthand, and
    // React warns on every rerender that swaps between the two forms for the
    // same value -- which is every click on a chip row. A console full of
    // warnings is one where a real error is never noticed. Same reasoning as
    // S.iconBtn's toggle.
    border: "1px solid var(--green)",
    color: "var(--on-accent)"
  },
  dayLabel: {
    fontSize: 12,
    color: "var(--muted)",
    margin: "12px 2px 6px"
  },
  expRow: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    background: "var(--card)",
    border: "1px solid var(--line)",
    borderRadius: 14,
    padding: "10px 12px",
    marginBottom: 6
  },
  expTitle: {
    fontSize: 14,
    fontWeight: 600,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis"
  },
  expSub: {
    fontSize: 12,
    color: "var(--muted)",
    marginTop: 2
  },
  expAmount: {
    fontWeight: 700,
    fontSize: 14
  },
  origTag: {
    fontSize: 11,
    color: "var(--ochre)"
  },
  delBtn: {
    border: "none",
    background: "none",
    color: "var(--muted)",
    fontSize: 16,
    cursor: "pointer",
    padding: "2px 4px"
  },
  miniBtn: {
    border: "1px solid var(--line)",
    background: "var(--card)",
    borderRadius: 8,
    fontSize: 12,
    padding: "4px 8px",
    cursor: "pointer",
    color: "var(--ink)"
  },
  miniDanger: {
    background: "var(--danger)",
    borderColor: "var(--danger)",
    color: "var(--on-accent)"
  },
  empty: {
    textAlign: "center",
    color: "var(--muted)",
    padding: "40px 16px",
    lineHeight: 1.6
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: 600,
    margin: "16px 0 6px"
  },
  input: {
    width: "100%",
    fontSize: 15,
    padding: "11px 12px",
    border: "1px solid var(--line)",
    borderRadius: 12,
    background: "var(--card)",
    color: "var(--ink)"
  },
  amountInput: {
    flex: 1,
    fontSize: 26,
    fontWeight: 700,
    padding: "10px 14px",
    border: "1px solid var(--line)",
    borderRadius: 12,
    background: "var(--card)",
    color: "var(--ink)",
    minWidth: 0,
    width: 100
  },
  seg: {
    display: "flex",
    border: "1px solid var(--line)",
    borderRadius: 12,
    overflow: "hidden",
    background: "var(--card)"
  },
  segWide: {
    display: "flex",
    border: "1px solid var(--line)",
    borderRadius: 12,
    overflow: "hidden",
    background: "var(--card)",
    width: "100%"
  },
  segBtn: {
    border: "none",
    background: "none",
    padding: "10px 8px",
    fontSize: 13,
    fontWeight: 600,
    color: "var(--muted)",
    cursor: "pointer",
    flex: 1,
    whiteSpace: "nowrap"
  },
  segOn: {
    background: "var(--green)",
    color: "var(--on-accent)"
  },
  segOnA: {
    background: "var(--blue)",
    color: "var(--on-accent)"
  },
  segOnB: {
    background: "var(--ochre)",
    color: "var(--on-accent)"
  },
  typeHint: {
    fontSize: 12,
    color: "var(--muted)",
    marginTop: 6
  },
  convertHint: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px 12px",
    marginTop: 8,
    fontSize: 13,
    fontWeight: 600,
    color: "var(--green)"
  },
  catGrid: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr 1fr",
    gap: 6
  },
  catBtn: {
    border: "1px solid var(--line)",
    background: "var(--card)",
    borderRadius: 12,
    padding: "10px 4px",
    fontSize: 12,
    cursor: "pointer",
    color: "var(--ink)",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 4
  },
  catOn: {
    borderColor: "var(--green)",
    background: "var(--tint-green)",
    fontWeight: 700
  },
  primaryBtn: {
    width: "100%",
    marginTop: 18,
    padding: 14,
    border: "none",
    borderRadius: 14,
    background: "var(--green-deep)",
    color: "var(--on-accent)",
    fontSize: 16,
    fontWeight: 700,
    cursor: "pointer"
  },
  ghostBtn: {
    width: "100%",
    marginTop: 12,
    padding: 12,
    border: "1px solid var(--line)",
    borderRadius: 14,
    background: "var(--card)",
    color: "var(--ink)",
    fontSize: 14,
    fontWeight: 600,
    cursor: "pointer"
  },
  budgetNote: {
    fontSize: 12,
    color: "var(--muted)",
    margin: "-6px 0 12px"
  },
  budgetRow: {
    background: "var(--card)",
    border: "1px solid var(--line)",
    borderRadius: 14,
    padding: "12px 14px",
    marginBottom: 8
  },
  budgetHead: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    fontSize: 14,
    fontWeight: 600
  },
  budgetInput: {
    width: 90,
    padding: "6px 8px",
    border: "1px solid var(--line)",
    borderRadius: 8,
    fontSize: 14,
    textAlign: "right",
    background: "var(--bg)",
    color: "var(--ink)"
  },
  barTrack: {
    height: 8,
    borderRadius: 6,
    background: "var(--bg)",
    marginTop: 10,
    overflow: "hidden"
  },
  namesRow: {
    display: "flex",
    alignItems: "center",
    gap: 14,
    fontSize: 14,
    flexWrap: "wrap"
  },
  provCard: {
    background: "var(--card)",
    border: "1px solid var(--line)",
    borderRadius: 16,
    padding: 14,
    marginTop: 12
  },
  provHead: {
    display: "flex",
    alignItems: "center",
    gap: 10
  },
  provLogo: {
    width: 38,
    height: 38,
    borderRadius: 10,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 13,
    fontWeight: 800,
    letterSpacing: -0.3,
    flexShrink: 0
  },
  provName: {
    fontSize: 15,
    fontWeight: 700
  },
  provMeta: {
    fontSize: 12,
    color: "var(--muted)",
    marginTop: 3,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap"
  },
  provPill: {
    fontSize: 11,
    fontWeight: 700,
    padding: "3px 8px",
    borderRadius: 999,
    whiteSpace: "nowrap"
  },
  provBtnRow: {
    display: "flex",
    gap: 8,
    marginTop: 12
  },
  rateEditRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    marginBottom: 8,
    fontSize: 14,
    whiteSpace: "nowrap"
  },
  privacyNote: {
    fontSize: 12,
    color: "var(--muted)",
    marginTop: 18,
    lineHeight: 1.5
  },
  errBox: {
    color: "var(--danger)",
    fontSize: 13,
    marginTop: 12,
    background: "var(--tint-danger)",
    padding: "8px 10px",
    borderRadius: 10
  },
  okBox: {
    color: "var(--green)",
    fontSize: 13,
    marginTop: 12,
    background: "var(--tint-green)",
    padding: "8px 10px",
    borderRadius: 10
  },
  calNav: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    margin: "4px 0 10px"
  },
  calCard: {
    background: "var(--card)",
    border: "1px solid var(--line)",
    borderRadius: 14,
    padding: 6,
    overflow: "hidden"
  },
  calWeekHead: {
    display: "flex"
  },
  calWeekDay: {
    flex: 1,
    textAlign: "center",
    fontSize: 10,
    fontWeight: 700,
    color: "var(--muted)",
    padding: "2px 0 4px",
    minWidth: 0
  },
  calGrid: {
    display: "flex",
    flexWrap: "wrap"
  },
  calCell: {
    width: "14.2857%",
    minHeight: 62,
    border: "none",
    background: "transparent",
    borderTop: "1px solid var(--line)",
    padding: "3px 2px",
    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    gap: 2,
    cursor: "pointer",
    minWidth: 0,
    overflow: "hidden",
    font: "inherit",
    color: "var(--ink)"
  },
  calDayNum: {
    fontSize: 11,
    color: "var(--muted)",
    textAlign: "left",
    paddingLeft: 2
  },
  calDayNumToday: {
    fontSize: 11,
    fontWeight: 800,
    color: "var(--on-accent)",
    background: "var(--green)",
    borderRadius: "50%",
    width: 18,
    height: 18,
    lineHeight: "18px",
    textAlign: "center",
    alignSelf: "flex-start"
  },
  calChips: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
    minWidth: 0
  },
  calChip: {
    fontSize: 9,
    lineHeight: 1.3,
    color: "var(--on-accent)",
    borderRadius: 4,
    padding: "1px 3px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    textAlign: "left"
  },
  calMore: {
    fontSize: 9,
    color: "var(--muted)",
    paddingLeft: 2,
    textAlign: "left"
  },
  calRow: {
    display: "flex",
    alignItems: "stretch",
    gap: 10,
    width: "100%",
    background: "var(--card)",
    border: "1px solid var(--line)",
    borderRadius: 12,
    padding: 10,
    marginBottom: 6,
    cursor: "pointer",
    font: "inherit",
    color: "var(--ink)",
    textAlign: "left"
  },
  calRowBar: {
    width: 4,
    borderRadius: 3,
    flexShrink: 0
  },
  calRowTitle: {
    display: "block",
    fontSize: 15,
    fontWeight: 600,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap"
  },
  calRowSub: {
    display: "block",
    fontSize: 12,
    color: "var(--muted)",
    marginTop: 2
  },
  modalWrap: {
    position: "fixed",
    inset: 0,
    background: "var(--overlay)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 16,
    zIndex: 50
  },
  modalCard: {
    background: "var(--elevated)",
    border: "1px solid var(--line)",
    borderRadius: 18,
    padding: 20,
    width: "100%",
    maxWidth: 440,
    maxHeight: "88vh",
    overflowY: "auto",
    boxShadow: "var(--shadow-modal)"
  },
  modalMeta: {
    fontSize: 13,
    color: "var(--muted)",
    marginTop: 6
  },
  switchRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    marginTop: 12,
    fontSize: 14,
    cursor: "pointer"
  },
  syncRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    background: "var(--card)",
    border: "1px solid var(--line)",
    borderRadius: 12,
    padding: 10,
    marginBottom: 6
  },
  toast: {
    position: "fixed",
    bottom: 92,
    left: "50%",
    transform: "translateX(-50%)",
    background: "var(--toast-bg)",
    color: "var(--toast-ink)",
    padding: "10px 16px",
    borderRadius: 12,
    fontSize: 13,
    zIndex: 20,
    maxWidth: "92vw"
  },
  tabbar: {
    position: "fixed",
    bottom: 0,
    left: 0,
    right: 0,
    maxWidth: 480,
    margin: "0 auto",
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr) auto minmax(0,1fr) minmax(0,1fr)",
    alignItems: "center",
    background: "var(--card)",
    borderTop: "1px solid var(--line)",
    padding: "6px 8px calc(8px + env(safe-area-inset-bottom))"
  },
  tabBtn: {
    minWidth: 0,
    border: "none",
    background: "none",
    cursor: "pointer",
    color: "var(--muted)",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 2,
    padding: "6px 0",
    borderRadius: 12
  },
  tabLabel: {
    fontSize: 11,
    maxWidth: "100%",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap"
  },
  tabActive: {
    color: "var(--green-deep)",
    fontWeight: 700
  },
  tabIcon: {
    fontSize: 20,
    lineHeight: 1
  },
  tabIconBig: {
    fontSize: 20,
    lineHeight: 1,
    background: "var(--green-deep)",
    color: "var(--on-accent)",
    width: 34,
    height: 34,
    borderRadius: 12,
    display: "flex",
    alignItems: "center",
    justifyContent: "center"
  }
};
ReactDOM.createRoot(document.getElementById("root")).render(/*#__PURE__*/React.createElement(App, null));
})();
