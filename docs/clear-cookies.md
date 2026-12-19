# Delete cookies in one Safari profile

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| Intended scope | Request |
| --- | --- |
| One known name, domain and path | [Exact target](#expire-one-cookie) |
| Script-visible root cookies | [Host with pageRoot](#clear-script-visible-root-cookies) |
| Host-only cookies across paths | [Host](#clear-host-only-cookies-across-paths) |
| Broad site cleanup | [Domain](#clear-a-whole-site) |

**Check the profile first.** Other tabs in that profile can lose their sign-in. A tab handle chooses the profile, even when the domain in the request differs from the tab’s site.

Use `clear_cookies` in personal mode. Read-only, owned and adopted modes exclude this profile-wide tool. For synthetic data in an owned QA tab, see [scoped synthetic cookies](qa-cookies.md).

Pass a tab handle in `tabId` to select its profile. Omitting it uses the selected profile. All modes can affect Secure cookies. Use `host.pageRoot` to preserve HttpOnly cookies. Responses omit cookie values.

## Expire one cookie

Use a single `target` with all five fields. The following request removes the host-only cookie named `Session` at path `/login` on `idp.example.com`.

```json
{
  "tabId": "p1t3",
  "target": {
    "domain": "idp.example.com",
    "name": "Session",
    "path": "/login",
    "hostOnly": true,
    "confirm": true
  }
}
```

- Use a bare hostname without a leading dot. Set `hostOnly` to false for a cookie set with a Domain attribute.
- The name and path are case-sensitive. Use an ASCII token of up to 256 characters and a literal absolute path of up to 1024 characters. Escapes, repeated slashes, dot segments, query strings and fragments are refused.
- Open the site and allow extension access in that profile first. Exact deletion requires a unique regular profile store. Ambiguous matches, visible partitions and mismatched scope are refused.
- A result of `{"exact":true,"removed":0}` means no matching cookie was visible. A count of one means a matching cookie was visible before expiry and absent on readback. Concurrent page writes and permission changes can affect these observations. An `outcome_unverified` error means the write may already have happened. Check the site before retrying.

The extension uses [cookies.set](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/cookies/set) with an expiration in the past. [cookies.remove](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/cookies/remove) selects by name and URL, which can match multiple scopes. Exact requests keep the domain nested on both sides of the bridge so older versions that require a top-level domain refuse them.

## Clear script-visible root cookies

For the narrower page-level workflow on an HTTPS host, set `pageRoot` inside `host`. This expires up to 32 host-only, non-HttpOnly cookies at path `/`. Cookies at other paths, Domain cookies and HttpOnly cookies stay in place. The hostname is explicit. A tab handle only selects the profile.

```json
{"tabId":"p1t3","host":{"domain":"idp.example.com","confirm":true,"pageRoot":true}}
```

The verified result includes `pageRoot: true` and a removal count. A missing scope marker means the requested result could not be verified. Do not widen the request after a failure.

## Clear host-only cookies across paths

Use `host` with a bare hostname and `confirm: true` to expire up to 32 visible host-only cookies across all paths on exactly that host.

```json
{"tabId":"p1t3","host":{"domain":"idp.example.com","confirm":true}}
```

This leaves cookies set with a Domain attribute, including `.idp.example.com`, and cookies on other hosts such as `login.idp.example.com` in place. Shared cookies can keep a session signed in.

The extension checks every candidate before writing. Missing access, ambiguous profile stores, duplicate cookie identities, unsupported names or paths, partitioned matches and more than 32 matches stop the operation. The same profile and access requirements as for `target` apply. A site block on the hostname or an overlapping parent or child domain also prevents the operation.

A result of `{"hostOnly":true,"removed":3}` means three matching cookies were visible before expiry and zero were visible on readback. No matching cookies yields zero. A concurrent update or lost reply can leave a partial change. If the tool reports `outcome_unverified`, check the site before any retry. Never switch to a wider deletion scope as a fallback.

## Clear a whole site

Passing a top-level `domain` alone clears **all visible cookies on that domain and its subdomains**. This can sign you out of multiple sites. Public suffixes are refused. A result containing `access: "not_granted"` means some cookies may have been invisible.

```json
{"domain": "idp.example.com", "tabId": "p1t3"}
```

Choose exactly one of `domain`, `host` or `target`. Both narrower forms keep the hostname nested so older extensions cannot mistake a request for a domain clear.
