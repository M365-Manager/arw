/* ============================================================================
 * PASSEPORT UNIQUE — LABO NUMÉRIQUE AR WAREMME & ESPACES MULTI-GROUPES
 * Authentification SSO (Portail GitHub Pages <-> Cloudflare Workers + D1),
 * Autocomplétion RGPD (>= 2 lettres), Code PIN 4 chiffres et Télémétrie Multi-Jeux.
 * ============================================================================ */
(function () {
  "use strict";

  const API_BASE =
    typeof window.PASSPORT_API_OVERRIDE === "string"
      ? window.PASSPORT_API_OVERRIDE
      : "https://archipel-azerty-pro.arw-fmttn.workers.dev";
  const ARCHIPEL_ORIGIN = "https://archipel-azerty-pro.arw-fmttn.workers.dev/";

  const KEY_TOKEN = "arw_passport_token";
  const KEY_USER_CACHE = "arw_passport_user";
  const KEY_LOCAL_FULLNAME = "arw_pp_local_fullname";
  const KEY_WS_CODE = "arw_workspace_code";
  const KEY_WS_CLASS = "arw_workspace_class_id";
  const KEY_INTERNAL_NAV = "arw_internal_nav_ts";
  const KEY_LEFT_TS = "arw_pp_left_ts";
  const KEY_EXT_EXIT = "arw_pp_ext_exit";
  // Retour arrière accidentel : la session reste active si l'onglet revient vite sur la plateforme
  // (enseignant : 45 min pour piloter un cours entier ; élève : 2 min seulement pour les PC partagés).
  const GRACE_BACK_TEACHER_MS = 45 * 60 * 1000;
  const GRACE_BACK_STUDENT_MS = 2 * 60 * 1000;

  let currentUser = null;
  let currentToken = null;
  let activeWorkspace = null;
  let suggestions = [];
  let activeSuggestIdx = -1;
  let selectedStudent = null;
  let suggestTimer = null;
  let suggestSeq = 0;
  let dialogEl = null;
  let pillContainerEl = null;
  let currentOptions = {
    mountSelector: ".top-actions",
    requireAuth: true,
    teacherOnly: false,
    onReady: null,
    beforeLogout: null,
  };

  // Stockage ÉPHÉMÈRE d'onglet (sessionStorage) pour les jetons de connexion :
  // fermer le navigateur, fermer l'onglet ou ouvrir un nouvel onglet déconnecte automatiquement l'élève.
  function safeGetSession(key) {
    try {
      return window.sessionStorage.getItem(key) || "";
    } catch (_e) {
      return "";
    }
  }

  function safeSetSession(key, val) {
    try {
      if (val) window.sessionStorage.setItem(key, val);
      else window.sessionStorage.removeItem(key);
    } catch (_e) {}
  }

  // Stockage local uniquement pour mémoriser le code public de l'école (ex. ARW26), jamais un compte élève.
  function safeGetLocalPref(key) {
    try {
      return window.localStorage.getItem(key) || "";
    } catch (_e) {
      return "";
    }
  }

  function safeSetLocalPref(key, val) {
    try {
      if (val) window.localStorage.setItem(key, val);
      else window.localStorage.removeItem(key);
    } catch (_e) {}
  }

  function purgeLegacyPersistentTokens() {
    try {
      window.localStorage.removeItem(KEY_TOKEN);
      window.localStorage.removeItem(KEY_USER_CACHE);
      window.localStorage.removeItem(KEY_WS_CLASS);
    } catch (_e) {}
  }

  function revokeTokenQuietly(tok) {
    if (!tok) return;
    try {
      fetch(API_BASE + "/api/auth/logout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + tok,
        },
        credentials: "omit",
        keepalive: true,
      }).catch(() => {});
    } catch (_e) {}
  }

  function isTrustedPlatformReferrer(ref) {
    if (!ref) return false;
    return (
      ref.startsWith("https://m365-manager.github.io") ||
      ref.startsWith("https://archipel-azerty-pro.arw-fmttn.workers.dev") ||
      ref.startsWith("http://localhost") ||
      ref.startsWith("http://127.0.0.1") ||
      (window.location.protocol === "file:" && ref.startsWith("file:"))
    );
  }

  function markInternalNavigation() {
    safeSetSession(KEY_INTERNAL_NAV, String(Date.now()));
  }

  function cachedRoleIsTeacher() {
    try {
      const raw = safeGetSession(KEY_USER_CACHE);
      if (!raw) return false;
      const u = JSON.parse(raw);
      return Boolean(u && (u.role === "teacher" || u.role === "super_admin"));
    } catch (_e) {
      return false;
    }
  }

  // Vrai si l'onglet vient de quitter la plateforme il y a peu, sans clic vers un site externe
  function isWithinBackForwardGrace() {
    if (safeGetSession(KEY_EXT_EXIT) === "1") return false;
    const leftTs = Number(safeGetSession(KEY_LEFT_TS) || 0);
    if (!leftTs) return false;
    const grace = cachedRoleIsTeacher() ? GRACE_BACK_TEACHER_MS : GRACE_BACK_STUDENT_MS;
    return Date.now() - leftTs < grace;
  }

  // Lien vers une autre page de la plateforme qui s'ouvre dans un NOUVEL onglet déjà connecté
  function buildSsoUrl(path) {
    const tok = currentToken || safeGetSession(KEY_TOKEN);
    const base = String(path || "index.html").split("#")[0];
    return tok ? base + "#sso=" + encodeURIComponent(tok) : base;
  }

  function openInNewTab(path) {
    window.open(buildSsoUrl(path), "_blank", "noopener");
    return true;
  }

  function parseFullLabelParts(item) {
    if (!item) return null;
    if (item.firstName && item.lastName) {
      return { firstName: String(item.firstName).trim(), lastName: String(item.lastName).trim() };
    }
    const lbl = String(item.fullLabel || "").trim();
    if (!lbl) return null;
    const parts = lbl.split(/\s+/);
    if (parts.length < 2) return { firstName: lbl, lastName: "" };
    // Si le premier bloc est en MAJUSCULES (ex. "ADAM Carla"), c'est NOM Prénom ; sinon Prénom Nom
    const firstIsUpper = parts[0].length >= 2 && parts[0] === parts[0].toUpperCase() && parts[parts.length - 1] !== parts[parts.length - 1].toUpperCase();
    if (firstIsUpper) {
      return { lastName: parts[0], firstName: parts.slice(1).join(" ") };
    }
    return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
  }

  function splitDisplayParts(user) {
    if (!user) return { firstName: "Élève", lastName: "", className: "" };
    try {
      const cachedRaw = safeGetSession(KEY_LOCAL_FULLNAME);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw);
        if (cached && cached.userId === user.id && cached.firstName) {
          return {
            firstName: cached.firstName,
            lastName: cached.lastName || "",
            className: user.className || "Général",
          };
        }
      }
    } catch (_e) {}
    const raw = String(user.publicDisplayName || "Élève").trim();
    const spaceIdx = raw.lastIndexOf(" ");
    const firstName = spaceIdx > 0 ? raw.slice(0, spaceIdx) : raw;
    const lastName = spaceIdx > 0 ? raw.slice(spaceIdx + 1) : "";
    return {
      firstName,
      lastName,
      className: user.className || "Général",
    };
  }

  function consumeUrlHandoffAndEnforceTabScope() {
    purgeLegacyPersistentTokens();

    const rawHash = window.location.hash;
    let hasFreshSso = false;
    let forcedLogout = false;

    if (rawHash && rawHash.length >= 2) {
      const params = new URLSearchParams(rawHash.slice(1));
      let changed = false;

      if (params.get("logout") === "1") {
        const oldTok = safeGetSession(KEY_TOKEN);
        revokeTokenQuietly(oldTok);
        safeSetSession(KEY_TOKEN, "");
        safeSetSession(KEY_USER_CACHE, "");
        params.delete("logout");
        forcedLogout = true;
        changed = true;
      }

      const sso = params.get("sso");
      if (sso && /^[A-Za-z0-9._~+/-]+=*$/.test(sso)) {
        safeSetSession(KEY_TOKEN, sso);
        hasFreshSso = true;
        params.delete("sso");
        changed = true;
      }

      if (changed && window.history && typeof window.history.replaceState === "function") {
        const rem = params.toString();
        const clean =
          window.location.pathname + window.location.search + (rem ? "#" + rem : "");
        window.history.replaceState(null, "", clean);
      }
    }

    const navStamp = Number(safeGetSession(KEY_INTERNAL_NAV) || 0);
    safeSetSession(KEY_INTERNAL_NAV, "");

    if (forcedLogout || hasFreshSso) return;

    // Si un jeton existait déjà dans cet onglet, vérifier que l'élève n'avait pas quitté la plateforme
    // (ex. parti sur un autre site puis revenu par favori, barre d'adresse ou bouton Précédent).
    const existingTok = safeGetSession(KEY_TOKEN);
    if (!existingTok) return;

    let navType = "";
    try {
      const entries =
        window.performance && typeof window.performance.getEntriesByType === "function"
          ? window.performance.getEntriesByType("navigation")
          : null;
      if (entries && entries[0] && entries[0].type) {
        navType = entries[0].type;
      }
    } catch (_e) {}

    const isReload = navType === "reload";
    const isRecentInternalClick = navStamp > 0 && Date.now() - navStamp < 20000;
    const isTrustedForwardNav =
      navType !== "back_forward" && isTrustedPlatformReferrer(document.referrer || "");
    const isGraceBackForward = navType === "back_forward" && isWithinBackForwardGrace();

    if (!isReload && !isRecentInternalClick && !isTrustedForwardNav && !isGraceBackForward) {
      revokeTokenQuietly(existingTok);
      safeSetSession(KEY_TOKEN, "");
      safeSetSession(KEY_USER_CACHE, "");
      safeSetSession(KEY_LOCAL_FULLNAME, "");
    }
    safeSetSession(KEY_EXT_EXIT, "");
  }

  async function apiFetch(path, options) {
    const opts = options || {};
    const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
    const token = currentToken || safeGetSession(KEY_TOKEN);
    if (token && !headers.Authorization) {
      headers.Authorization = "Bearer " + token;
    }

    const res = await fetch(API_BASE + path, {
      method: opts.method || "GET",
      headers,
      credentials: "omit",
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      keepalive: Boolean(opts.keepalive),
    });

    let data = null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) {
      try {
        data = await res.json();
      } catch (_e) {}
    } else {
      data = await res.text();
    }

    if (!res.ok) {
      const err = new Error((data && data.error) || "Erreur serveur (" + res.status + ")");
      err.status = res.status;
      err.code = data && data.code;
      throw err;
    }

    if (data && typeof data === "object" && typeof data.sessionToken === "string") {
      currentToken = data.sessionToken;
      safeSetSession(KEY_TOKEN, data.sessionToken);
    }

    return data;
  }

  function injectStyles() {
    if (document.getElementById("arwPassportStyles")) return;
    const st = document.createElement("style");
    st.id = "arwPassportStyles";
    st.textContent = `
      dialog#arwPassportDialog:modal {
        overscroll-behavior: contain;
      }
      dialog#arwPassportDialog::backdrop {
        overflow: hidden;
        overscroll-behavior: contain;
        background: rgba(15, 23, 42, 0.44);
        backdrop-filter: blur(4px);
      }
      dialog#arwPassportDialog {
        border: 1px solid rgba(15, 23, 42, 0.10);
        border-radius: 16px;
        background: #ffffff;
        color: #182230;
        max-width: 480px;
        width: calc(100% - 28px);
        padding: 24px 26px;
        box-shadow: 0 22px 54px rgba(15, 23, 42, 0.18);
        font-family: system-ui, -apple-system, "Segoe UI", Arial, sans-serif;
        font-style: normal;
      }
      body.dys-mode dialog#arwPassportDialog {
        background: #fffdf9;
        font-family: Arial, Verdana, sans-serif;
      }
      .arw-pp-kicker {
        font-size: 11.5px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: #1d4ed8;
        margin-bottom: 4px;
      }
      .arw-pp-title {
        margin: 0 0 6px;
        font-size: 21px;
        font-weight: 800;
        letter-spacing: -0.015em;
        color: #182230;
      }
      .arw-pp-sub {
        margin: 0 0 14px;
        font-size: 13.5px;
        color: #5b6677;
        line-height: 1.45;
      }
      .arw-pp-tabs {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 5px;
        background: #f3f4f6;
        padding: 4px;
        border-radius: 10px;
        margin-bottom: 14px;
      }
      .arw-pp-tab {
        border: none;
        background: transparent;
        color: #5b6677;
        font-family: inherit;
        font-size: 13.5px;
        font-weight: 700;
        padding: 8px 10px;
        border-radius: 7px;
        cursor: pointer;
      }
      .arw-pp-tab.active {
        background: #ffffff;
        color: #182230;
        box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
      }
      .arw-pp-err {
        background: #fef2f2;
        border: 1px solid rgba(220, 38, 38, 0.3);
        color: #b91c1c;
        padding: 9px 12px;
        border-radius: 9px;
        font-size: 13.5px;
        font-weight: 700;
        margin-bottom: 12px;
      }
      .arw-pp-field {
        margin-bottom: 11px;
      }
      .arw-pp-field label {
        display: block;
        font-size: 13px;
        font-weight: 700;
        color: #182230;
        margin-bottom: 3px;
      }
      .arw-pp-hint {
        display: block;
        font-size: 12px;
        color: #5b6677;
        margin-bottom: 5px;
      }
      .arw-pp-input, .arw-pp-select {
        width: 100%;
        padding: 10px 12px;
        border: 1px solid rgba(15, 23, 42, 0.16);
        border-radius: 9px;
        background: #ffffff;
        color: #182230;
        font-family: inherit;
        font-size: 15px;
      }
      .arw-pp-input:focus, .arw-pp-select:focus {
        outline: 2px solid #1d4ed8;
        outline-offset: 1px;
        border-color: #1d4ed8;
      }
      .arw-pp-code {
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }
      .arw-pp-pin {
        text-align: center;
        font-size: 22px;
        font-weight: 800;
        letter-spacing: 0.45em;
        font-variant-numeric: tabular-nums;
      }
      .arw-pp-row2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      @media (max-width: 520px) {
        .arw-pp-row2 { grid-template-columns: 1fr; }
      }
      .arw-pp-inline {
        display: flex;
        gap: 8px;
      }
      .arw-pp-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        width: 100%;
        min-height: 42px;
        padding: 10px 16px;
        border: none;
        border-radius: 9px;
        background: #1d4ed8;
        color: #ffffff;
        font-family: inherit;
        font-size: 14.5px;
        font-weight: 700;
        cursor: pointer;
      }
      .arw-pp-btn:hover:not(:disabled) { background: #1e40af; }
      .arw-pp-btn:disabled { opacity: 0.6; cursor: not-allowed; }
      .arw-pp-btn-sm {
        border: 1px solid rgba(15, 23, 42, 0.14);
        background: #f8fafc;
        color: #182230;
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 700;
        padding: 6px 10px;
        border-radius: 7px;
        cursor: pointer;
        white-space: nowrap;
      }
      .arw-pp-btn-sm:hover { background: #eef2f7; }
      .arw-pp-wsbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 9px 12px;
        background: #f8fafc;
        border: 1px solid rgba(15, 23, 42, 0.09);
        border-radius: 10px;
        margin-bottom: 12px;
      }
      .arw-pp-wsbar small {
        display: block;
        font-size: 11px;
        font-weight: 800;
        text-transform: uppercase;
        color: #1d4ed8;
      }
      .arw-pp-wsbar strong {
        font-size: 14px;
      }
      .arw-pp-suggest {
        list-style: none;
        margin: 5px 0 0;
        padding: 4px;
        border: 1px solid rgba(15, 23, 42, 0.14);
        border-radius: 10px;
        background: #ffffff;
        box-shadow: 0 10px 24px rgba(15, 23, 42, 0.09);
        max-height: 210px;
        overflow-y: auto;
      }
      .arw-pp-suggest li {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 10px;
        border-radius: 7px;
        cursor: pointer;
        font-size: 14px;
      }
      .arw-pp-suggest li:hover,
      .arw-pp-suggest li.is-active {
        background: #eff6ff;
      }
      .arw-pp-suggest-cls {
        font-size: 11.5px;
        font-weight: 800;
        background: #f1f5f9;
        color: #475569;
        padding: 2px 8px;
        border-radius: 999px;
      }
      .arw-pp-picked {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 12px;
        background: #eff6ff;
        border: 1px solid rgba(29, 78, 216, 0.24);
        border-radius: 10px;
        margin-bottom: 11px;
      }
      .arw-pp-picked strong { display: block; font-size: 14.5px; }
      .arw-pp-picked span { font-size: 12px; color: #475569; }
      .arw-pp-hidden { display: none !important; }

      /* Badge Topbar Passeport */
      .arw-topbar-passport {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .arw-user-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 5px 10px;
        border-radius: 999px;
        background: #f1f5f9;
        border: 1px solid rgba(15, 23, 42, 0.09);
        font-size: 12.8px;
        font-weight: 700;
        color: #182230;
        white-space: nowrap;
      }
      .arw-user-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #16a34a;
      }
      .arw-logout-btn {
        border: 1px solid rgba(220, 38, 38, 0.24);
        background: #fef2f2;
        color: #b91c1c;
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 700;
        padding: 5px 10px;
        min-height: 32px;
        border-radius: 8px;
        cursor: pointer;
        white-space: nowrap;
      }
      .arw-logout-btn:hover {
        background: #fee2e2;
      }
      .arw-prof-pill-link {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        text-decoration: none;
        border: 1px solid rgba(29, 78, 216, 0.24);
        background: #eff6ff;
        color: #1e40af;
        font-size: 12.5px;
        font-weight: 700;
        padding: 5px 10px;
        min-height: 32px;
        border-radius: 8px;
        white-space: nowrap;
      }
      .arw-prof-pill-link:hover { background: #dbeafe; }
      .arw-details-invite {
        margin-top: 12px;
        padding-top: 10px;
        border-top: 1px solid rgba(15, 23, 42, 0.08);
        font-size: 12.5px;
      }
      .arw-details-invite summary {
        cursor: pointer;
        color: #5b6677;
        font-weight: 700;
      }
    `;
    document.head.appendChild(st);
  }

  function showDialogError(msg) {
    if (!dialogEl) return;
    const box = dialogEl.querySelector("#arwPpErr");
    if (!msg) {
      box.classList.add("arw-pp-hidden");
      box.textContent = "";
    } else {
      box.textContent = msg;
      box.classList.remove("arw-pp-hidden");
    }
  }

  function ensureDialog() {
    if (dialogEl) return dialogEl;
    injectStyles();

    const dlg = document.createElement("dialog");
    dlg.id = "arwPassportDialog";
    dlg.setAttribute("aria-labelledby", "arwPpTitle");
    dlg.innerHTML = `
      <h1 class="arw-pp-title" id="arwPpTitle">Connexion</h1>
      <p class="arw-pp-sub" id="arwPpSub">Connecte-toi pour lancer les activités.</p>

      <div class="arw-pp-tabs" id="arwPpTabs" role="tablist">
        <button type="button" role="tab" aria-selected="true" class="arw-pp-tab active" id="arwTabStudent">Élève</button>
        <button type="button" role="tab" aria-selected="false" class="arw-pp-tab" id="arwTabTeacher">Professeur</button>
      </div>

      <div id="arwPpErr" class="arw-pp-err arw-pp-hidden" role="alert"></div>

      <!-- ONGLET ÉLÈVE / PARTICIPANT -->
      <div id="arwPaneStudent">
        <form id="arwCodeForm">
          <div class="arw-pp-field">
            <label for="arwCodeInp">Code de la classe</label>
            <span class="arw-pp-hint">Indiqué au tableau (ex. ARW26).</span>
            <div class="arw-pp-inline">
              <input id="arwCodeInp" type="text" class="arw-pp-input arw-pp-code" maxlength="20" autocomplete="off" spellcheck="false" placeholder="ARW26" required>
              <button type="submit" class="arw-pp-btn" id="arwCodeBtn" style="width:auto;white-space:nowrap;">Continuer &rarr;</button>
            </div>
          </div>
        </form>

        <div id="arwWsBar" class="arw-pp-wsbar arw-pp-hidden">
          <div>
            <strong id="arwWsLabel">Athénée Royal de Waremme</strong>
          </div>
          <button type="button" class="arw-pp-btn-sm" id="arwWsChangeBtn">Changer</button>
        </div>

        <!-- Mode Liste fermée -->
        <form id="arwRosterForm" class="arw-pp-hidden">
          <div class="arw-pp-field" id="arwClassWrap">
            <label for="arwClassSel">Ta classe</label>
            <select id="arwClassSel" class="arw-pp-select"></select>
          </div>

          <div class="arw-pp-field" id="arwSearchWrap">
            <label for="arwSearchInp">Ton nom ou prénom</label>
            <span class="arw-pp-hint">Tape les premières lettres de ton nom.</span>
            <input id="arwSearchInp" type="text" class="arw-pp-input" autocomplete="off" spellcheck="false" placeholder="Ex. Du... ou Carla...">
            <ul id="arwSuggestList" class="arw-pp-suggest arw-pp-hidden" role="listbox"></ul>
          </div>

          <div id="arwPickedBox" class="arw-pp-picked arw-pp-hidden">
            <div>
              <strong id="arwPickedName">NOM Prénom</strong>
              <span id="arwPickedMeta">Classe 1A</span>
            </div>
            <button type="button" class="arw-pp-btn-sm" id="arwPickedChangeBtn">Changer</button>
          </div>

          <div class="arw-pp-field arw-pp-hidden" id="arwRosterPinWrap">
            <label id="arwRosterPinLbl" for="arwRosterPinInp">Ton code à 4 chiffres</label>
            <span class="arw-pp-hint" id="arwRosterPinHint">Saisis tes 4 chiffres.</span>
            <input id="arwRosterPinInp" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" class="arw-pp-input arw-pp-pin" autocomplete="off" placeholder="••••">
          </div>

          <button type="submit" class="arw-pp-btn arw-pp-hidden" id="arwRosterSubmitBtn">C'est parti &rarr;</button>
        </form>

        <!-- Mode Code ouvert guidé -->
        <form id="arwOpenForm" class="arw-pp-hidden">
          <div class="arw-pp-row2">
            <div class="arw-pp-field">
              <label for="arwOpenFirst">Prénom</label>
              <input id="arwOpenFirst" type="text" class="arw-pp-input" maxlength="36" required placeholder="Ex. Julie">
            </div>
            <div class="arw-pp-field">
              <label for="arwOpenLast">Nom</label>
              <input id="arwOpenLast" type="text" class="arw-pp-input" maxlength="36" required placeholder="Ex. Martin">
            </div>
          </div>
          <div class="arw-pp-field">
            <label for="arwOpenGroup">Classe / Département / Fonction (optionnel)</label>
            <input id="arwOpenGroup" type="text" class="arw-pp-input" maxlength="36" placeholder="Ex. Comptabilité, Groupe B...">
          </div>
          <div class="arw-pp-field arw-pp-hidden" id="arwOpenPinWrap">
            <label for="arwOpenPinInp">Code PIN personnel (4 chiffres)</label>
            <span class="arw-pp-hint">Permet de sécuriser et retrouver ton profil.</span>
            <input id="arwOpenPinInp" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" class="arw-pp-input arw-pp-pin" autocomplete="off" placeholder="••••">
          </div>
          <button type="submit" class="arw-pp-btn" id="arwOpenSubmitBtn">Entrer &rarr;</button>
        </form>
      </div>

      <!-- ONGLET PROFESSEUR / ANIMATEUR -->
      <div id="arwPaneTeacher" class="arw-pp-hidden">
        <form id="arwTeacherForm">
          <div class="arw-pp-field">
            <label for="arwProfEmail">Adresse e-mail enseignant / animateur</label>
            <input id="arwProfEmail" type="email" class="arw-pp-input" autocomplete="email" required placeholder="prenom.nom@ecole.be">
          </div>
          <div class="arw-pp-field">
            <label for="arwProfPwd">Mot de passe</label>
            <input id="arwProfPwd" type="password" class="arw-pp-input" autocomplete="current-password" required minlength="6">
          </div>
          <button type="submit" class="arw-pp-btn" id="arwProfSubmitBtn">Connexion Enseignant &rarr;</button>
        </form>

        <details class="arw-details-invite" id="arwInviteDetails">
          <summary>J'ai reçu un code d'invitation collègue / animateur</summary>
          <form id="arwInviteForm" style="margin-top:10px;">
            <div class="arw-pp-field">
              <label for="arwInvCode">Code d'invitation</label>
              <input id="arwInvCode" type="text" class="arw-pp-input arw-pp-code" required placeholder="PROF-XXXX-XXXX">
            </div>
            <div class="arw-pp-row2">
              <div class="arw-pp-field">
                <label for="arwInvFirst">Prénom</label>
                <input id="arwInvFirst" type="text" class="arw-pp-input" required maxlength="32">
              </div>
              <div class="arw-pp-field">
                <label for="arwInvLast">Nom</label>
                <input id="arwInvLast" type="text" class="arw-pp-input" required maxlength="32">
              </div>
            </div>
            <div class="arw-pp-field">
              <label for="arwInvEmail">Adresse e-mail</label>
              <input id="arwInvEmail" type="email" class="arw-pp-input" required>
            </div>
            <div class="arw-pp-field">
              <label for="arwInvPwd">Choisir un mot de passe (6+ car.)</label>
              <input id="arwInvPwd" type="password" class="arw-pp-input" required minlength="6">
            </div>
            <button type="submit" class="arw-pp-btn" id="arwInvSubmitBtn">Activer mon compte &rarr;</button>
          </form>
        </details>
      </div>
    `;

    // Empêcher la fermeture par Échap si l'authentification est obligatoire et qu'aucun compte n'est actif
    dlg.addEventListener("cancel", (e) => {
      const mustStayOpen =
        (currentOptions.requireAuth && !currentUser) ||
        (currentOptions.teacherOnly &&
          (!currentUser || (currentUser.role !== "teacher" && currentUser.role !== "super_admin")));
      if (mustStayOpen) {
        e.preventDefault();
      }
    });

    document.body.appendChild(dlg);
    dialogEl = dlg;
    wireDialogEvents(dlg);

    const savedCode = safeGetLocalPref(KEY_WS_CODE);
    if (savedCode) {
      dlg.querySelector("#arwCodeInp").value = savedCode;
      lookupWorkspace(savedCode, true);
    }

    return dlg;
  }

  function switchDialogTab(tab) {
    if (!dialogEl) return;
    showDialogError(null);
    const isTeacher = tab === "teacher";
    const tStu = dialogEl.querySelector("#arwTabStudent");
    const tPro = dialogEl.querySelector("#arwTabTeacher");
    tStu.classList.toggle("active", !isTeacher);
    tStu.setAttribute("aria-selected", String(!isTeacher));
    tPro.classList.toggle("active", isTeacher);
    tPro.setAttribute("aria-selected", String(isTeacher));
    dialogEl.querySelector("#arwPaneStudent").classList.toggle("arw-pp-hidden", isTeacher);
    dialogEl.querySelector("#arwPaneTeacher").classList.toggle("arw-pp-hidden", !isTeacher);
  }

  async function lookupWorkspace(rawCode, silent) {
    if (!dialogEl) return;
    const code = String(rawCode || "").trim().toUpperCase();
    if (code.length < 2) return;
    if (!silent) showDialogError(null);
    const btn = dialogEl.querySelector("#arwCodeBtn");
    btn.disabled = true;
    try {
      const ws = await apiFetch("/api/passport/workspace", {
        method: "POST",
        body: { accessCode: code },
      });
      activeWorkspace = ws;
      safeSetLocalPref(KEY_WS_CODE, ws.accessCode);
      renderDialogWorkspace();
    } catch (err) {
      if (!silent) showDialogError(err.message || "Code d'accès introuvable.");
    } finally {
      btn.disabled = false;
    }
  }

  function renderDialogWorkspace() {
    if (!dialogEl) return;
    const codeForm = dialogEl.querySelector("#arwCodeForm");
    const wsBar = dialogEl.querySelector("#arwWsBar");
    const rosterForm = dialogEl.querySelector("#arwRosterForm");
    const openForm = dialogEl.querySelector("#arwOpenForm");

    if (!activeWorkspace) {
      codeForm.classList.remove("arw-pp-hidden");
      wsBar.classList.add("arw-pp-hidden");
      rosterForm.classList.add("arw-pp-hidden");
      openForm.classList.add("arw-pp-hidden");
      return;
    }

    codeForm.classList.add("arw-pp-hidden");
    wsBar.classList.remove("arw-pp-hidden");
    dialogEl.querySelector("#arwWsLabel").textContent = activeWorkspace.name;

    if (activeWorkspace.entryMode === "roster") {
      openForm.classList.add("arw-pp-hidden");
      rosterForm.classList.remove("arw-pp-hidden");

      const sel = dialogEl.querySelector("#arwClassSel");
      sel.innerHTML = "";
      const optAll = document.createElement("option");
      optAll.value = "";
      optAll.textContent = "Toutes les classes";
      sel.appendChild(optAll);

      (activeWorkspace.classes || []).forEach((c) => {
        const o = document.createElement("option");
        o.value = c.id;
        o.textContent = c.name;
        sel.appendChild(o);
      });
      dialogEl
        .querySelector("#arwClassWrap")
        .classList.toggle("arw-pp-hidden", (activeWorkspace.classes || []).length === 0);

      const savedCls = safeGetSession(KEY_WS_CLASS);
      if (savedCls && (activeWorkspace.classes || []).some((c) => c.id === savedCls)) {
        sel.value = savedCls;
      }
      resetPickedStudent(false);
    } else {
      rosterForm.classList.add("arw-pp-hidden");
      openForm.classList.remove("arw-pp-hidden");
      const pinWrap = dialogEl.querySelector("#arwOpenPinWrap");
      const pinInp = dialogEl.querySelector("#arwOpenPinInp");
      pinWrap.classList.toggle("arw-pp-hidden", !activeWorkspace.requirePin);
      pinInp.required = Boolean(activeWorkspace.requirePin);
      pinInp.value = "";
    }
  }

  function resetPickedStudent(focusSearch) {
    if (!dialogEl) return;
    selectedStudent = null;
    suggestions = [];
    activeSuggestIdx = -1;
    const sInp = dialogEl.querySelector("#arwSearchInp");
    sInp.value = "";
    dialogEl.querySelector("#arwRosterPinInp").value = "";
    hideSuggestDropdown();

    dialogEl.querySelector("#arwSearchWrap").classList.remove("arw-pp-hidden");
    dialogEl.querySelector("#arwPickedBox").classList.add("arw-pp-hidden");
    dialogEl.querySelector("#arwRosterPinWrap").classList.add("arw-pp-hidden");
    dialogEl.querySelector("#arwRosterSubmitBtn").classList.add("arw-pp-hidden");
    if (focusSearch) setTimeout(() => sInp.focus(), 20);
  }

  function hideSuggestDropdown() {
    if (!dialogEl) return;
    const ul = dialogEl.querySelector("#arwSuggestList");
    ul.classList.add("arw-pp-hidden");
    ul.innerHTML = "";
    activeSuggestIdx = -1;
  }

  function renderSuggestDropdown() {
    if (!dialogEl) return;
    const ul = dialogEl.querySelector("#arwSuggestList");
    ul.innerHTML = "";
    if (suggestions.length === 0) {
      hideSuggestDropdown();
      return;
    }
    suggestions.forEach((item, idx) => {
      const li = document.createElement("li");
      if (idx === activeSuggestIdx) li.classList.add("is-active");
      const left = document.createElement("strong");
      left.textContent = item.fullLabel;
      const right = document.createElement("span");
      right.className = "arw-pp-suggest-cls";
      right.textContent = item.className || "Élève";
      li.append(left, right);
      li.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        pickStudent(item);
      });
      ul.appendChild(li);
    });
    ul.classList.remove("arw-pp-hidden");
  }

  function pickStudent(item) {
    if (!dialogEl || !activeWorkspace) return;
    selectedStudent = item;
    showDialogError(null);
    hideSuggestDropdown();

    dialogEl.querySelector("#arwSearchWrap").classList.add("arw-pp-hidden");
    dialogEl.querySelector("#arwPickedBox").classList.remove("arw-pp-hidden");
    dialogEl.querySelector("#arwPickedName").textContent = item.fullLabel;
    dialogEl.querySelector("#arwPickedMeta").textContent = item.className
      ? "Classe " + item.className
      : "";

    const pinWrap = dialogEl.querySelector("#arwRosterPinWrap");
    const pinInp = dialogEl.querySelector("#arwRosterPinInp");
    const subBtn = dialogEl.querySelector("#arwRosterSubmitBtn");
    pinInp.value = "";
    subBtn.classList.remove("arw-pp-hidden");

    if (activeWorkspace.requirePin) {
      pinWrap.classList.remove("arw-pp-hidden");
      const lbl = dialogEl.querySelector("#arwRosterPinLbl");
      const hint = dialogEl.querySelector("#arwRosterPinHint");
      if (item.hasPin) {
        lbl.textContent = "Ton code à 4 chiffres";
        hint.textContent = "Code oublié ? Préviens le professeur.";
      } else {
        lbl.textContent = "Choisis un code secret à 4 chiffres";
        hint.textContent = "Retiens-le bien pour tes prochaines séances.";
      }
      setTimeout(() => pinInp.focus(), 20);
    } else {
      pinWrap.classList.add("arw-pp-hidden");
      setTimeout(() => subBtn.focus(), 20);
    }
  }

  function runSuggestQuery() {
    if (!dialogEl || !activeWorkspace || activeWorkspace.entryMode !== "roster") return;
    const q = dialogEl.querySelector("#arwSearchInp").value.trim();
    if (q.replace(/\s+/g, "").length < 2) {
      suggestions = [];
      hideSuggestDropdown();
      return;
    }
    const seq = ++suggestSeq;
    const classId = dialogEl.querySelector("#arwClassSel").value || null;
    apiFetch("/api/passport/suggest", {
      method: "POST",
      body: { accessCode: activeWorkspace.accessCode, classId, query: q },
    })
      .then((res) => {
        if (seq !== suggestSeq) return;
        suggestions = res.suggestions || [];
        activeSuggestIdx = suggestions.length > 0 ? 0 : -1;
        renderSuggestDropdown();
      })
      .catch(() => {
        if (seq !== suggestSeq) return;
        suggestions = [];
        hideSuggestDropdown();
      });
  }

  function wireDialogEvents(dlg) {
    dlg.querySelector("#arwTabStudent").addEventListener("click", () => switchDialogTab("student"));
    dlg.querySelector("#arwTabTeacher").addEventListener("click", () => switchDialogTab("teacher"));

    dlg.querySelector("#arwCodeForm").addEventListener("submit", (e) => {
      e.preventDefault();
      lookupWorkspace(dlg.querySelector("#arwCodeInp").value, false);
    });

    dlg.querySelector("#arwWsChangeBtn").addEventListener("click", () => {
      activeWorkspace = null;
      resetPickedStudent(false);
      showDialogError(null);
      renderDialogWorkspace();
      const inp = dlg.querySelector("#arwCodeInp");
      inp.select();
      inp.focus();
    });

    dlg.querySelector("#arwClassSel").addEventListener("change", (e) => {
      safeSetSession(KEY_WS_CLASS, e.target.value);
      if (selectedStudent) resetPickedStudent(true);
      else runSuggestQuery();
    });

    const searchInp = dlg.querySelector("#arwSearchInp");
    searchInp.addEventListener("input", () => {
      showDialogError(null);
      if (suggestTimer) clearTimeout(suggestTimer);
      suggestTimer = setTimeout(runSuggestQuery, 130);
    });

    searchInp.addEventListener("keydown", (e) => {
      if (suggestions.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        activeSuggestIdx = (activeSuggestIdx + 1) % suggestions.length;
        renderSuggestDropdown();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        activeSuggestIdx = (activeSuggestIdx - 1 + suggestions.length) % suggestions.length;
        renderSuggestDropdown();
      } else if (e.key === "Enter" && activeSuggestIdx >= 0) {
        e.preventDefault();
        pickStudent(suggestions[activeSuggestIdx]);
      } else if (e.key === "Escape") {
        hideSuggestDropdown();
      }
    });

    dlg.querySelector("#arwPickedChangeBtn").addEventListener("click", () => {
      showDialogError(null);
      resetPickedStudent(true);
    });

    ["#arwRosterPinInp", "#arwOpenPinInp"].forEach((sel) => {
      const el = dlg.querySelector(sel);
      el.addEventListener("input", () => {
        const clean = el.value.replace(/\D+/g, "").slice(0, 4);
        if (el.value !== clean) el.value = clean;
      });
    });

    dlg.querySelector("#arwRosterForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!activeWorkspace || !selectedStudent) {
        showDialogError("Sélectionne d'abord ton nom dans la liste.");
        return;
      }
      const pinVal = dlg.querySelector("#arwRosterPinInp").value.trim();
      if (activeWorkspace.requirePin && !/^\d{4}$/.test(pinVal)) {
        showDialogError("Ton code PIN doit comporter exactement 4 chiffres.");
        return;
      }
      const btn = dlg.querySelector("#arwRosterSubmitBtn");
      btn.disabled = true;
      showDialogError(null);
      try {
        const pickedNames = parseFullLabelParts(selectedStudent);
        const res = await apiFetch("/api/passport/login", {
          method: "POST",
          body: {
            accessCode: activeWorkspace.accessCode,
            userId: selectedStudent.userId,
            pin: selectedStudent.hasPin ? pinVal : undefined,
            newPin: !selectedStudent.hasPin ? pinVal : undefined,
            sessionMode: "shared_pc",
          },
        });
        if (pickedNames && res && res.user) {
          safeSetSession(
            KEY_LOCAL_FULLNAME,
            JSON.stringify({
              userId: res.user.id,
              firstName: pickedNames.firstName,
              lastName: pickedNames.lastName,
            }),
          );
        }
        handleAuthenticated(res.user, res.sessionToken);
      } catch (err) {
        if (err.code === "PIN_SETUP_REQUIRED" && selectedStudent) {
          selectedStudent.hasPin = false;
          pickStudent(selectedStudent);
        }
        showDialogError(err.message || "Connexion impossible.");
      } finally {
        btn.disabled = false;
      }
    });

    dlg.querySelector("#arwOpenForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!activeWorkspace) return;
      const firstName = dlg.querySelector("#arwOpenFirst").value.trim();
      const lastName = dlg.querySelector("#arwOpenLast").value.trim();
      const groupLabel = dlg.querySelector("#arwOpenGroup").value.trim();
      const pinVal = dlg.querySelector("#arwOpenPinInp").value.trim();
      if (activeWorkspace.requirePin && !/^\d{4}$/.test(pinVal)) {
        showDialogError("Choisis un code PIN à 4 chiffres.");
        return;
      }
      const btn = dlg.querySelector("#arwOpenSubmitBtn");
      btn.disabled = true;
      showDialogError(null);
      try {
        const res = await apiFetch("/api/passport/login", {
          method: "POST",
          body: {
            accessCode: activeWorkspace.accessCode,
            firstName,
            lastName,
            groupLabel: groupLabel || undefined,
            pin: activeWorkspace.requirePin ? pinVal : undefined,
            sessionMode: "shared_pc",
          },
        });
        if (res && res.user) {
          safeSetSession(
            KEY_LOCAL_FULLNAME,
            JSON.stringify({ userId: res.user.id, firstName, lastName }),
          );
        }
        handleAuthenticated(res.user, res.sessionToken);
      } catch (err) {
        showDialogError(err.message || "Accès refusé.");
      } finally {
        btn.disabled = false;
      }
    });

    dlg.querySelector("#arwTeacherForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = dlg.querySelector("#arwProfEmail").value.trim();
      const password = dlg.querySelector("#arwProfPwd").value;
      const btn = dlg.querySelector("#arwProfSubmitBtn");
      btn.disabled = true;
      showDialogError(null);
      try {
        const res = await apiFetch("/api/auth/login", {
          method: "POST",
          body: { email, password, sessionMode: "personal_pc" },
        });
        dlg.querySelector("#arwProfPwd").value = "";
        handleAuthenticated(res.user, res.sessionToken);
      } catch (err) {
        showDialogError(err.message || "Identifiants enseignant invalides.");
      } finally {
        btn.disabled = false;
      }
    });

    dlg.querySelector("#arwInviteForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = dlg.querySelector("#arwInvSubmitBtn");
      btn.disabled = true;
      showDialogError(null);
      try {
        const res = await apiFetch("/api/auth/register", {
          method: "POST",
          body: {
            teacherInviteCode: dlg.querySelector("#arwInvCode").value.trim(),
            realFirstName: dlg.querySelector("#arwInvFirst").value.trim(),
            realLastName: dlg.querySelector("#arwInvLast").value.trim(),
            email: dlg.querySelector("#arwInvEmail").value.trim(),
            password: dlg.querySelector("#arwInvPwd").value,
            sessionMode: "personal_pc",
            keyboardLayout: "be",
          },
        });
        dlg.querySelector("#arwInviteForm").reset();
        handleAuthenticated(res.user, res.sessionToken);
      } catch (err) {
        showDialogError(err.message || "Code d'invitation invalide.");
      } finally {
        btn.disabled = false;
      }
    });
  }

  function rewriteArchipelLinks() {
    const token = currentToken || safeGetSession(KEY_TOKEN);
    const links = document.querySelectorAll('a[href*="archipel-azerty-pro.arw-fmttn.workers.dev"]');
    links.forEach((a) => {
      a.href = token
        ? ARCHIPEL_ORIGIN + "#sso=" + encodeURIComponent(token)
        : ARCHIPEL_ORIGIN + "#logout=1";
    });
  }

  function renderTopbarPill() {
    injectStyles();
    if (!pillContainerEl) {
      const host = document.querySelector(currentOptions.mountSelector);
      if (!host) return;
      pillContainerEl = document.createElement("div");
      pillContainerEl.className = "arw-topbar-passport";
      host.insertBefore(pillContainerEl, host.firstChild);
    }

    pillContainerEl.innerHTML = "";
    if (!currentUser) {
      const loginBtn = document.createElement("button");
      loginBtn.type = "button";
      loginBtn.className = "arw-pp-btn-sm";
      loginBtn.textContent = "Se connecter";
      loginBtn.onclick = () => openLoginModal();
      pillContainerEl.appendChild(loginBtn);
      return;
    }

    const isProf = currentUser.role === "teacher" || currentUser.role === "super_admin";
    const pill = document.createElement("span");
    pill.className = "arw-user-pill";
    const labelText = isProf
      ? "Prof. " + currentUser.publicDisplayName
      : currentUser.publicDisplayName + (currentUser.className ? " · " + currentUser.className : "");
    pill.innerHTML = '<span class="arw-user-dot" aria-hidden="true"></span><span></span>';
    pill.lastChild.textContent = labelText;
    pillContainerEl.appendChild(pill);

    if (isProf && !window.location.pathname.endsWith("prof.html")) {
      const profLink = document.createElement("a");
      profLink.className = "arw-prof-pill-link";
      profLink.href = buildSsoUrl("prof.html");
      profLink.target = "_blank";
      profLink.rel = "noopener";
      profLink.title = "S'ouvre dans un nouvel onglet : la page actuelle reste ouverte";
      profLink.textContent = "Espace Enseignant \u2197";
      profLink.addEventListener("click", () => {
        profLink.href = buildSsoUrl("prof.html");
      });
      pillContainerEl.appendChild(profLink);
    }

    const outBtn = document.createElement("button");
    outBtn.type = "button";
    outBtn.className = "arw-logout-btn";
    outBtn.textContent = "Se déconnecter";
    outBtn.onclick = () => logout();
    pillContainerEl.appendChild(outBtn);
  }

  function handleAuthenticated(user, token) {
    if (currentOptions.teacherOnly && user && user.role !== "teacher" && user.role !== "super_admin") {
      showDialogError("Cette page est réservée aux comptes Enseignant / Animateur.");
      switchDialogTab("teacher");
      return;
    }
    currentUser = user;
    if (token) {
      currentToken = token;
      safeSetSession(KEY_TOKEN, token);
    }
    safeSetSession(KEY_USER_CACHE, user ? JSON.stringify(user) : "");

    if (dialogEl && dialogEl.open) {
      dialogEl.close();
    }
    renderTopbarPill();
    rewriteArchipelLinks();
    if (typeof currentOptions.onReady === "function") {
      currentOptions.onReady(currentUser);
    }
    window.dispatchEvent(new CustomEvent("arw:passport-ready", { detail: { user: currentUser } }));
  }

  function resetModalInputsForNextUser() {
    if (!dialogEl) return;
    resetPickedStudent(false);
    ["#arwOpenFirst", "#arwOpenLast", "#arwOpenGroup", "#arwOpenPinInp", "#arwProfPwd"].forEach((sel) => {
      const el = dialogEl.querySelector(sel);
      if (el) el.value = "";
    });
    showDialogError(null);
  }

  function openLoginModal(preferTab) {
    const dlg = ensureDialog();
    resetModalInputsForNextUser();
    if (currentOptions.teacherOnly || preferTab === "teacher") {
      switchDialogTab("teacher");
      dlg.querySelector("#arwTabStudent").classList.add("arw-pp-hidden");
      dlg.querySelector("#arwPpTabs").style.gridTemplateColumns = "1fr";
    } else {
      dlg.querySelector("#arwTabStudent").classList.remove("arw-pp-hidden");
      dlg.querySelector("#arwPpTabs").style.gridTemplateColumns = "1fr 1fr";
      switchDialogTab(preferTab || "student");
    }
    if (!dlg.open) {
      dlg.showModal();
    }
  }

  async function logout(forceBypassGuard) {
    if (!forceBypassGuard && typeof currentOptions.beforeLogout === "function") {
      const allow = currentOptions.beforeLogout(() => logout(true));
      if (allow === false) return;
    }
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } catch (_e) {}
    currentUser = null;
    currentToken = null;
    safeSetSession(KEY_TOKEN, "");
    safeSetSession(KEY_USER_CACHE, "");
    safeSetSession(KEY_LOCAL_FULLNAME, "");
    purgeLegacyPersistentTokens();
    resetModalInputsForNextUser();
    renderTopbarPill();
    rewriteArchipelLinks();
    if (typeof currentOptions.onReady === "function") {
      currentOptions.onReady(null);
    }
    window.dispatchEvent(new CustomEvent("arw:passport-ready", { detail: { user: null } }));
    if (currentOptions.requireAuth || currentOptions.teacherOnly) {
      openLoginModal(currentOptions.teacherOnly ? "teacher" : "student");
    }
  }

  // Marquer les clics internes entre pages de notre plateforme (index <-> poste-contamine <-> kahoot <-> prof)
  document.addEventListener(
    "click",
    (ev) => {
      const a = ev.target && ev.target.closest ? ev.target.closest("a[href]") : null;
      if (!a) return;
      if (a.target && a.target.toLowerCase() === "_blank") return;
      const rawHref = a.getAttribute("href") || "";
      if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("javascript:")) return;
      try {
        const dest = new URL(a.href, window.location.href);
        const isInternalDest =
          dest.origin === window.location.origin ||
          dest.origin === "https://m365-manager.github.io" ||
          dest.origin === "https://archipel-azerty-pro.arw-fmttn.workers.dev";
        safeSetSession(KEY_EXT_EXIT, isInternalDest ? "" : "1");
        if (isInternalDest) {
          markInternalNavigation();
          if (dest.origin === "https://archipel-azerty-pro.arw-fmttn.workers.dev") {
            const tok = currentToken || safeGetSession(KEY_TOKEN);
            a.href = tok
              ? ARCHIPEL_ORIGIN + "#sso=" + encodeURIComponent(tok)
              : ARCHIPEL_ORIGIN + "#logout=1";
          }
        }
      } catch (_e) {}
    },
    true,
  );

  // Protection BFCache : si quelqu'un avait quitté la page vers un site externe puis clique sur Précédent,
  // déconnecter immédiatement la session précédente.
  window.addEventListener("pagehide", () => {
    safeSetSession(KEY_LEFT_TS, String(Date.now()));
  });

  window.addEventListener("pageshow", (ev) => {
    if (!ev.persisted) return;
    // Retour arrière accidentel et rapide (sans passage par un site externe) : on garde la session
    if (isWithinBackForwardGrace()) {
      safeSetSession(KEY_EXT_EXIT, "");
      return;
    }
    const oldTok = currentToken || safeGetSession(KEY_TOKEN);
    if (oldTok) {
      revokeTokenQuietly(oldTok);
    }
    currentUser = null;
    currentToken = null;
    safeSetSession(KEY_TOKEN, "");
    safeSetSession(KEY_USER_CACHE, "");
    safeSetSession(KEY_LOCAL_FULLNAME, "");
    resetModalInputsForNextUser();
    renderTopbarPill();
    rewriteArchipelLinks();
    if (typeof currentOptions.onReady === "function") {
      currentOptions.onReady(null);
    }
    window.dispatchEvent(new CustomEvent("arw:passport-ready", { detail: { user: null } }));
    if (currentOptions.requireAuth || currentOptions.teacherOnly) {
      openLoginModal(currentOptions.teacherOnly ? "teacher" : "student");
    }
  });

  async function init(opts) {
    currentOptions = Object.assign(currentOptions, opts || {});
    consumeUrlHandoffAndEnforceTabScope();
    injectStyles();

    currentToken = safeGetSession(KEY_TOKEN) || null;
    if (currentToken) {
      try {
        const me = await apiFetch("/api/auth/me", { method: "GET" });
        if (me && me.authenticated && me.user) {
          if (
            currentOptions.teacherOnly &&
            me.user.role !== "teacher" &&
            me.user.role !== "super_admin"
          ) {
            renderTopbarPill();
            openLoginModal("teacher");
            return null;
          }
          handleAuthenticated(me.user, currentToken);
          return me.user;
        }
      } catch (_e) {
        // Jeton expiré ou révoqué
      }
      currentToken = null;
      safeSetSession(KEY_TOKEN, "");
      safeSetSession(KEY_USER_CACHE, "");
      safeSetSession(KEY_LOCAL_FULLNAME, "");
    }

    renderTopbarPill();
    rewriteArchipelLinks();
    if (typeof currentOptions.onReady === "function") {
      currentOptions.onReady(null);
    }

    if (currentOptions.requireAuth || currentOptions.teacherOnly) {
      openLoginModal(currentOptions.teacherOnly ? "teacher" : "student");
    }
    return null;
  }

  async function recordActivity(payload) {
    if (!currentUser && !safeGetSession(KEY_TOKEN)) return null;
    try {
      return await apiFetch("/api/activity/record", {
        method: "POST",
        body: payload,
        keepalive: true,
      });
    } catch (_e) {
      return null;
    }
  }

  async function recordKahootSession(payload) {
    if (!currentUser) return null;
    try {
      return await apiFetch("/api/activity/kahoot-session", {
        method: "POST",
        body: payload,
        keepalive: true,
      });
    } catch (_e) {
      return null;
    }
  }

  window.ARWPassport = {
    API_BASE,
    init,
    apiFetch,
    openLoginModal,
    logout,
    getUser: () => currentUser,
    getToken: () => currentToken || safeGetSession(KEY_TOKEN) || null,
    markInternalNavigation,
    isTeacher: () =>
      Boolean(
        currentUser && (currentUser.role === "teacher" || currentUser.role === "super_admin"),
      ),
    splitDisplayParts: () => splitDisplayParts(currentUser),
    buildSsoUrl,
    openInNewTab,
    recordActivity,
    recordKahootSession,
  };
})();
