"use strict";

// `clear_cookies`: removing a site's cookies in the profile this instance runs in.

// --- Cookies ---------------------------------------------------------

// Page JavaScript cannot delete an HttpOnly cookie, so an identity provider that
// remembers the last account in one keeps offering it after the app's own
// logout. The cookies API reaches HttpOnly and Secure cookies alike, and each
// Safari profile runs its own instance of this extension with that profile's
// cookie store. Only a count is returned, never a cookie's name or value.
//
// The cookies API shows only the cookies whose own domain the extension has host
// access to, so cookies it cannot see are left in place, and the result says so
// whenever that may have happened.

// The server checks the domain's shape before it is sent; this is the same rule,
// so a request that bypassed it cannot widen the match to every site. One label
// alone is refused, except `localhost`, so `com` cannot clear everything under it.
const COOKIE_DOMAIN =
    /^(?=.{1,253}$)(?:localhost|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/;

const COOKIES_NOT_GRANTED_HINT =
    "MCPSafari has not reached a page on this domain in this Safari profile, so cookies set for "
    + "it may have been out of sight and left in place: Safari shows the extension only the cookies "
    + "of sites it can access. If the user has not allowed the site, they can do so from the "
    + "MCPSafari button in Safari's toolbar on a page of that site, then retry.";

// A public suffix is shared by unrelated sites: `co.uk` covers every British
// company's site and `github.io` every GitHub Pages site, so clearing one would
// sign the user out of all of them. The list's private section counts too, the
// suffixes companies such as GitHub and Amazon give their customers.
// `localhost` is the one name allowed, though the list's default rule makes it a
// suffix. The list is tldts, loaded before this file; the server doesn't keep a
// copy, so this is the only place it's checked.
function isPublicSuffix(domain) {
    return domain !== "localhost"
        && tldts.getPublicSuffix(domain, { allowPrivateDomains: true, extractHostname: false }) === domain;
}

// A cookie's domain may carry a leading dot, which marks it as sent to subdomains
// too and is not part of the host.
function cookieHost(cookie) {
    return String(cookie.domain).replace(/^\./, "").toLowerCase();
}

function cookieInDomain(cookie, domain) {
    const host = cookieHost(cookie);
    return host === domain || host.endsWith(`.${domain}`);
}

// `cookies.remove` names a cookie by a URL it would be sent to, plus its name.
// A Secure cookie is only sent over https, and the path must be the cookie's own.
function cookieRemoval(cookie) {
    const removal = {
        url: `http${cookie.secure ? "s" : ""}://${cookieHost(cookie)}${cookie.path || "/"}`,
        name: cookie.name,
    };
    if (cookie.storeId) removal.storeId = cookie.storeId;
    if (cookie.partitionKey) removal.partitionKey = cookie.partitionKey;
    return removal;
}

// Safari grants a site together with its subdomains, so a site reached at
// `idp.example.com` covers `login.idp.example.com`. The reverse does not hold: a
// reached `login.idp.example.com` says nothing about cookies set for
// `.idp.example.com`, which the cookies API shows only with that domain granted.
function domainIsGranted(domain) {
    for (const origin of grantedOrigins) {
        let host;
        try {
            host = new URL(origin).hostname;
        } catch {
            continue;
        }
        if (domain === host || domain.endsWith(`.${host}`)) return true;
    }
    return false;
}

// Safari's default cookie store is not the profile's. Measured on Safari 26 in a
// second profile, `getAll` without a `storeId` read an empty store that held no
// tab, while the profile's cookies sat in another. The profile's store is the one
// holding its tabs, which are the only tabs this instance can see.
async function profileCookieStoreId(requireUnique = false) {
    const [stores, tabs] = await Promise.all([browser.cookies.getAllCookieStores(), browser.tabs.query({})]);
    const ours = new Set(tabs.map((tab) => tab.id));
    const matches = stores.filter((candidate) => !candidate.incognito
        && (candidate.tabIds || []).some((tabId) => ours.has(tabId)));
    if (requireUnique && (matches.length !== 1 || !matches[0].id || matches[0].incognito !== false)) {
        throw new Error("Cannot identify a unique profile cookie store");
    }
    const store = matches[0];
    if (!store) {
        const error = new Error(
            "No cookie store holds a tab of this Safari profile, so there is nothing to clear it in. "
            + "Open a tab in the profile with tabs_create, then retry."
        );
        error.code = "no_cookie_store";
        error.recoveryAction = "inspect_error";
        throw error;
    }
    return store.id;
}

async function handleClearCookies(params) {
    const scope = Object.hasOwn(params, "target") ? "target" : Object.hasOwn(params, "host") ? "host" : "domain";
    if (Object.keys(params).some((key) => key !== "tabId" && key !== scope)) {
        throw Object.assign(new Error("Supply one of domain, host or target."), { code: "invalid_input", recoveryAction: "fix_input" });
    }
    const raw = scope === "domain" ? params.domain : params[scope]?.domain;
    const domain = typeof raw === "string" ? raw.toLowerCase() : "";
    if (!COOKIE_DOMAIN.test(domain)) {
        const error = new Error("domain must be a bare hostname such as idp.example.com");
        error.code = "invalid_input";
        error.recoveryAction = "fix_input";
        throw error;
    }
    if (isPublicSuffix(domain)) {
        const error = new Error(
            `${domain} is a public suffix that unrelated sites share, so clearing it would remove all of their `
            + `cookies. Name the site itself, such as example.${domain}.`
        );
        error.code = "invalid_input";
        error.recoveryAction = "fix_input";
        throw error;
    }

    if (scope !== "domain") return expireScopedCookies(domain, params[scope], scope === "target");

    let cookies;
    try {
        cookies = await withDeadline(
            profileCookieStoreId().then((storeId) => browser.cookies.getAll({ domain, storeId })),
            PERMISSION_DEADLINE_MS
        );
    } catch (err) {
        if (!(err instanceof DeadlineExceeded)) throw err;
        throw cookiesNotRespondingError(domain);
    }

    // `getAll({domain})` already means "this domain or a subdomain of it", but a
    // cookie set for a parent (`.example.com` when asked for `idp.example.com`)
    // is not the caller's to remove, so the match is held to that here too.
    const matching = (Array.isArray(cookies) ? cookies : []).filter((cookie) => cookieInDomain(cookie, domain));
    // Each removal stands alone, so one Safari refuses doesn't lose the count of
    // the ones that went.
    const outcomes = await Promise.allSettled(matching.map((cookie) => browser.cookies.remove(cookieRemoval(cookie))));
    // `remove` resolves to null when there was nothing to remove.
    const removed = outcomes.filter((outcome) => outcome.status === "fulfilled" && outcome.value !== null).length;
    const failures = outcomes.filter((outcome) => outcome.status === "rejected");
    // When none went, Safari's own reason is the answer.
    if (failures.length > 0 && removed === 0) throw failures[0].reason;

    const result = { removed, ...(failures.length > 0 ? { failed: failures.length } : {}) };
    // Said even when some were removed: those may be a reached subdomain's, with
    // the domain's own cookies still in place.
    if (!domainIsGranted(domain)) {
        return { ...result, access: "not_granted", accessHint: COOKIES_NOT_GRANTED_HINT };
    }
    return result;
}

// The lookup has no tab and no page, so a slow answer is Safari's, not a
// permission question about a tab. Nothing has been removed at this point.
function cookiesNotRespondingError(domain) {
    const error = new Error(
        `Safari didn't answer the cookie lookup for ${domain} within ${PERMISSION_DEADLINE_MS / 1000} seconds, `
        + "so nothing was removed. Retry the call."
    );
    error.code = "cookies_not_responding";
    error.retryable = true;
    error.recoveryAction = "retry";
    return error;
}

// URL-based remove can select a different cookie with the same name. Expire
// the exact host/domain and path instead, without copying the cookie value.
function validCookieIdentity({ name, path }) {
    return typeof name === "string" && /^[a-zA-Z0-9!#$%&'*+.^_`|~-]{1,256}$/.test(name)
        && typeof path === "string" && /^\/[a-zA-Z0-9/._~!$&'()*+,=:@-]{0,1023}$/.test(path)
        && !path.includes("//") && !path.split("/").some((part) => part === "." || part === "..");
}

// Validate the entire set before any write. Cookies with a Domain attribute
// may share an identity with a host-only cookie in some stores. Never guess.
function scopedCookies(cookies, storeId, domain, target, pageRoot) {
    if (!Array.isArray(cookies)) throw new Error();
    const identities = new Set();
    const matching = [];
    for (const cookie of cookies) {
        if (cookieHost(cookie) !== domain) continue;
        if (target && (cookie.name !== target.name || cookie.path !== target.path)) continue;
        if (typeof cookie.hostOnly !== "boolean" || cookie.storeId !== storeId) throw new Error();
        const key = JSON.stringify([cookie.name, cookie.path]);
        if (identities.has(key)) throw new Error();
        identities.add(key);
        if (!target && !cookie.hostOnly) continue;
        if (pageRoot && (cookie.httpOnly === true || cookie.path !== "/")) continue;
        if ((target && cookie.hostOnly !== target.hostOnly)
            || (cookie.hostOnly && cookie.domain.startsWith("."))
            || cookie.partitionKey != null || cookie.partitioned || cookie.firstPartyDomain
            || typeof cookie.httpOnly !== "boolean" || typeof cookie.secure !== "boolean"
            || !validCookieIdentity(cookie) || matching.length >= 32) throw new Error();
        const url = new URL(`https://${domain}${cookie.path}`);
        if (url.hostname !== domain || url.pathname !== cookie.path) throw new Error();
        matching.push({
            url: url.href, name: cookie.name, path: cookie.path, storeId, ...(cookie.hostOnly ? {} : { domain }),
            value: "", expirationDate: 1, httpOnly: cookie.httpOnly, secure: cookie.secure,
        });
    }
    return matching;
}

async function expireScopedCookies(domain, scope, single) {
    const pageRoot = !single && scope.pageRoot === true;
    if (scope.confirm !== true || scope.domain !== domain || Object.keys(scope).length !== (single ? 5 : pageRoot ? 3 : 2)
        || (single && (typeof scope.hostOnly !== "boolean" || !validCookieIdentity(scope)))) {
        throw Object.assign(new Error("Invalid or unconfirmed cookie scope."), { code: "invalid_input", recoveryAction: "fix_input" });
    }
    const deadline = Date.now() + PERMISSION_DEADLINE_MS;
    const remaining = () => {
        const ms = deadline - Date.now();
        if (ms <= 0 || !domainIsGranted(domain) || cookieDomainBlocked(domain)) throw new Error();
        return ms;
    };
    const run = operation => {
        const ms = remaining();
        return withDeadline(operation(), ms);
    };
    let attempted = false;
    try {
        if (new URL("https://" + domain).hostname !== domain || typeof browser.cookies.set !== "function") throw new Error();
        const storeId = await run(() => profileCookieStoreId(true));
        const lookup = async () => {
            const filter = { domain, storeId, ...(single ? { name: scope.name } : {}) };
            const cookies = await run(() => browser.cookies.getAll(filter));
            remaining();
            return scopedCookies(cookies, storeId, domain, single ? scope : null, pageRoot);
        };
        const writes = await lookup();
        for (const details of writes) {
            await run(() => {
                attempted = true;
                return browser.cookies.set(details);
            });
        }
        if (writes.length && (await run(() => profileCookieStoreId(true)) !== storeId || (await lookup()).length)) {
            throw new Error();
        }
        return { [single ? "exact" : pageRoot ? "pageRoot" : "hostOnly"]: true, removed: writes.length };
    } catch {
        // API exceptions may contain sensitive details. A timeout cannot cancel a write.
        throw Object.assign(new Error(attempted
            ? "Safari could not verify cookie deletion. Some changes may have applied. Check the site before retrying."
            : "Check site access, the selected store and unpartitioned cookie scope (up to 32). No deletion was attempted."), {
            code: attempted ? "outcome_unverified" : "cookie_scope_unavailable",
            retryable: false, recoveryAction: "inspect_error",
        });
    }
}
