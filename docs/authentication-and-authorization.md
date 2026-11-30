# Authentication and authorization: this project and an enterprise setup

How the server decides who is calling and what they may do, and how a company would do the same job. Section 2 describes this project and comes from reading the files listed in section 6. Sections 2.6 and 2.7 come from a real run of the issuer and the server. Section 3 describes common enterprise practice in general terms, and I did not check it against any vendor's documentation.

## 1. Two questions

| | Question | Answer here | Refusal |
|---|---|---|---|
| Authentication | Who is calling? | A signed token, checked on every request | `401` |
| Authorization | What may they do? | Scopes per tool, and who owns a session | `403` |

A `401` means "I don't know who you are". A `403` means "I know who you are, and you may not do this".

## 2. In this project

### 2.1 Getting a token

The token issuer and the MCP server are two separate programs. The issuer signs tokens with a private key. The server only holds the matching public key, so it can check a token but cannot make one.

```mermaid
flowchart LR
    You["You run<br/>pnpm issuer token"] --> Issuer["Token issuer<br/>port 4769"]
    Issuer -->|signs with its private key| Token["Token<br/>sub, scope, aud, exp"]
    Token --> Client["Client sends<br/>Authorization: Bearer"]
    Client --> Server["MCP server<br/>port 4768"]
    Issuer -.->|publishes the public key at /jwks.json| Server
    classDef identity fill:#fef3c7,stroke:#d97706,color:#78350f
    class Issuer,Token identity
```

The issuer has no login page, no passwords and no token endpoint. You run a command, for example:

```bash
pnpm issuer token --sub alice --scope "mcp:tools weather:use"
```

| Item | Claim | What it means |
|---|---|---|
| 2.1.1 | `iss` | The issuer's address. The server refuses any other issuer. |
| 2.1.2 | `sub` | Who the token is for, such as `alice`. It names the session owner, the rate-limit bucket and the audit line. |
| 2.1.3 | `aud` | The address of this server (`MCP_SERVER_URL`). A token made for another server is refused. |
| 2.1.4 | `scope` | Space-separated permissions, such as `mcp:tools weather:use`. |
| 2.1.5 | `exp` | When it expires. One hour by default; `--ttl` sets the seconds. |

The private key lives in `.auth/issuer-key.json`, which is git-ignored and written with file mode `0600`. The tokens are signed with RS256.

### 2.2 What happens on every request to `/mcp`

Each request passes these checks in order. The first one that refuses ends the request.

```mermaid
flowchart TB
    A["Client request<br/>POST /mcp with a Bearer token"] --> B["Origin and size checks<br/>wrong origin 403, too big 413"]
    B --> C["Authentication: who are you?<br/>bad token 401"]
    C --> D["Authorization: what may you call?<br/>missing scope 403"]
    D --> E["Rate limit per caller<br/>too many 429"]
    E --> F["Session owner check<br/>not your session 403"]
    F --> G["Tool runs<br/>one audit line per call"]
    Issuer["Token issuer<br/>public key at /jwks.json"] -.-> C
    classDef identity fill:#fef3c7,stroke:#d97706,color:#78350f
    classDef permission fill:#e0e7ff,stroke:#6366f1,color:#312e81
    class C,Issuer identity
    class D,F permission
```

Amber boxes decide who is calling, and blue boxes decide what they may do.

| Item | Check | What it does | Refusal |
|---|---|---|---|
| 2.2.1 | Origin check | A request whose `Origin` header is not in the list is refused, which stops a web page on another site from calling the server. A request with no `Origin` header passes. `ALLOWED_ORIGINS` sets the list; the default is the dashboard's `http://localhost:4767` and `http://127.0.0.1:4767`. Always on, even with auth off. | `403` |
| 2.2.2 | Size limit | A body over `MAX_BODY_BYTES` (1 MiB by default) is refused before anything reads it. | `413` |
| 2.2.3 | Authentication | Reads `Authorization: Bearer <token>` and checks the signature (with the public key from the issuer's `/jwks.json`, fetched and cached), the issuer, the audience and the expiry. Only the RS256 algorithm is accepted. Runs only with `AUTH_REQUIRED=1`. | `401` for no token or a bad one, `400` for a header that is not `Bearer <token>`, `503` if the issuer's keys cannot be fetched |
| 2.2.4 | Authorization | `/mcp` needs the `mcp:tools` scope. Then one table maps each tool, prompt and resource to the scope it needs (section 2.3). | `403` with `insufficient_scope` and the scopes that were missing |
| 2.2.5 | Rate limit | Counted per `sub`, or per IP address when auth is off. `RATE_LIMIT_PER_MINUTE` sets it (120 by default; 0 turns it off). | `429` with `Retry-After` |
| 2.2.6 | Session owner | A stateful session remembers which `sub` opened it. Another caller using its id is refused, before an instance rebuilds the session from Redis. Skipped when auth is off. | `403` |
| 2.2.7 | Audit log | One JSON line per tool call with `sub`, session, tool, allowed or denied, outcome and duration. It records the tool name only, never the arguments or the result. | none |

With no token, the `401` carries a `WWW-Authenticate` header that points to `/.well-known/oauth-protected-resource/mcp`, so a client can find out which issuer to ask.

### 2.3 Which scope each tool needs

| Item | Scope | What it allows |
|---|---|---|
| 2.3.1 | `mcp:tools` | Reaching `/mcp` at all, and listing tools. |
| 2.3.2 | `weather:use` | `add`, `divide`, `get_weather`, `get_weather_batch`, `set_home_location`, `get_home_weather`. |
| 2.3.3 | `review:read` | `get_diff`, `read_file`, the `review_code` prompt and `repo://` resources. |
| 2.3.4 | `review:run` | `run_checks`, the only tool that starts processes on the server's machine. |

A tool that is not in the table is denied, because it needs a scope `tool:<name>` that no token carries. So a token with only `mcp:tools` can list the tools but cannot call any of them.

### 2.4 What is not behind the token

- **stdio.** It is never guarded, because the client starts the server itself.
- **The metadata routes.** `/.well-known/oauth-protected-resource` and its `/mcp` form are public, because a client reads them before it has a token.
- **The admin port.** `/healthz` and `/readyz` (Stage 12) are on a separate port with no token. It is off unless `ADMIN_PORT` is set, it listens on `127.0.0.1` by default, and the Compose stack does not publish it.
- **Everything, when auth is off.** `AUTH_REQUIRED=1` turns authentication and scopes on, and it needs `ISSUER_URL`. With `NODE_ENV=production` the server refuses to start unless `AUTH_REQUIRED=1`.

### 2.5 Limits of this setup

- **No login, consent or refresh.** You run a command to get a token, and when it expires you run it again.
- **No revocation.** A token works until `exp`, because the server only checks the signature, issuer, audience and expiry.
- **Scopes are whatever you ask for.** Nothing checks them against a list of users.
- **No OAuth flow for clients.** The issuer's metadata at `/.well-known/oauth-authorization-server` holds only `issuer` and `jwks_uri`. A client that starts OAuth discovery by itself fails, because `authorization_endpoint`, `token_endpoint` and `response_types_supported` are missing. Send the token as a header instead.
- **One signing key.** The issuer publishes a single key. Tokens carry a key id, but there is no tool to rotate keys.
- **The rate limit is per instance.** It is kept in memory, so two instances allow twice as many requests.
- **The session-owner refusal is not audited.** In the run in section 2.7, a `403` for using another caller's session id wrote no audit line, because it refuses before the tool runs. A refusal for a missing scope does write one (`decision=denied`).
- **Docker Compose.** The Compose issuer's port is not published to your Mac. Make a token with `docker compose -f docker/compose.scale.yml exec -T issuer node packages/server/build/auth/issuer-cli.js token --sub alice --scope "mcp:tools weather:use"`.

### 2.6 Worked example, part 1: no token

This part and 2.7 come from a real run. The issuer ran on port 4791 and the server, with `AUTH_REQUIRED=1`, on port 4792. A throwaway script that is not in the repo made the calls, so the addresses below are those test ports. To repeat it by hand, see [connecting-clients.md, section 10](connecting-clients.md#10-using-tokens-stage-9).

```mermaid
sequenceDiagram
    participant A as Alice
    participant S as MCP server
    participant I as Token issuer
    A->>S: POST /mcp with no token
    S-->>A: 401 and a pointer to the resource metadata
    A->>S: GET the resource metadata
    S-->>A: tokens for this server come from the issuer
    A->>I: GET the authorization server metadata
    I-->>A: only issuer and jwks_uri, so no login page
    Note over A,I: Alice runs pnpm issuer token by hand
    I-->>A: a signed token
    A->>S: POST /mcp with the Bearer token
    S-->>A: 200
```

| Item | Step | What happened |
|---|---|---|
| 2.6.1 | Call with no token | `POST /mcp` with no `Authorization` header gave `401` and `WWW-Authenticate: Bearer resource_metadata="http://localhost:4792/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`. It says a token with `mcp:tools` is needed and where to read more. |
| 2.6.2 | Read the pointer | The metadata held `{"resource":"http://localhost:4792/mcp","authorization_servers":["http://localhost:4791"],"bearer_methods_supported":["header"]}`. So the tokens for this server come from `http://localhost:4791`. |
| 2.6.3 | Ask the issuer where to log in | `GET /.well-known/oauth-authorization-server` on the issuer returned `{"issuer":"http://localhost:4791","jwks_uri":"http://localhost:4791/jwks.json"}`. A real provider also lists a login page (`authorization_endpoint`) and a token address (`token_endpoint`), as in 3.3. Ours lists neither, so the automatic flow ends here. |
| 2.6.4 | Get a token by hand | `pnpm issuer token --sub alice --scope "mcp:tools weather:use"`. The run called the issuer program directly, with the test addresses. |

The token was 606 characters, in three parts separated by dots. Decoded:

```
header : {"alg":"RS256","typ":"at+jwt","kid":"key-mwdl1th2"}
payload: {"scope":"mcp:tools weather:use","iss":"http://localhost:4791","sub":"alice",
          "aud":"http://localhost:4792/mcp","iat":…,"exp":…}
```

`kid` names the key that signed it, `iat` is when it was made, and `exp` was 3600 seconds after `iat`.

### 2.7 Worked example, part 2: a token is present

Alice sent the token. `initialize` returned `200` with a session id, and `add` with 2 and 3 returned `200` and the text `5`. The checks that ran, in order, are 2.2.1 to 2.2.7. Then each check was broken on purpose, one at a time:

| Item | What was sent | Answer | Check that should catch it |
|---|---|---|---|
| 2.7.1 | Payload edited (`sub` from alice to bob), signature unchanged | `401`, `error="invalid_token"` | Signature (2.2.3) |
| 2.7.2 | A token made for `http://localhost:9999/mcp` | `401` | Audience (2.2.3) |
| 2.7.3 | A token made with `--ttl 1`, sent 2.5 seconds later | `401` | Expiry (2.2.3) |
| 2.7.4 | The text `not.a.jwt` | `401` | Not a token (2.2.3) |
| 2.7.5 | `Authorization: Basic abc` | `400` | Wrong header form (2.2.3) |
| 2.7.6 | Carol, scope `mcp:tools` only, calls `get_weather` | `403`, `insufficient_scope`, `scope="weather:use"` | Authorization (2.2.4) |
| 2.7.7 | The same Carol token, `tools/list` | `200` | Only the base scope is needed (2.3.1) |
| 2.7.8 | Carol with all of Alice's scopes, using Alice's session id | `403` | Session owner (2.2.6) |
| 2.7.9 | Alice, her own session id | `200` | Same session, right owner |

I printed the `WWW-Authenticate` header only for the edited token (2.7.1). For 2.7.2 and 2.7.3 the check is inferred from what was changed, because the answers do not say which check failed.

The server wrote four audit lines, and none holds the arguments. Lines 2 and 3 are Carol's `get_weather` call (2.7.6) and a Carol `add` call that needed the same missing scope:

```
sub=alice tool=add          decision=allowed outcome=ok
sub=carol tool=get_weather  decision=denied  missing=["weather:use"]
sub=carol tool=add          decision=denied  missing=["weather:use"]
sub=alice tool=add          decision=allowed outcome=ok
```

The session-owner refusal in 2.7.8 wrote no line, which is listed as a limit in 2.5. The issuer-down case (`503`) was not run and is known only from the code.

## 3. In an enterprise application

This section is general industry practice. The comment at the top of [issuer.ts](../packages/server/src/auth/issuer.ts) says our issuer stands in for a provider such as Auth0, Okta or Keycloak.

### 3.1 Logging in and calling an API

The first picture is the login. The second is every later call.

```mermaid
flowchart LR
    U["User and app"] -->|log in| IdP["Identity provider<br/>login, SSO, MFA"]
    IdP <-->|users, groups, roles| Dir["Company directory"]
    IdP -->|short-lived token| U
    classDef identity fill:#fef3c7,stroke:#d97706,color:#78350f
    class IdP,Dir identity
```

```mermaid
flowchart LR
    U["User and app"] -->|token| GW["API gateway<br/>checks the token"]
    GW --> S["Service<br/>checks roles and policy"]
    GW --> L["Audit and monitoring<br/>central logs, alerts"]
    S --> L
    IdP["Identity provider<br/>public keys"] -.-> GW
    classDef identity fill:#fef3c7,stroke:#d97706,color:#78350f
    classDef permission fill:#e0e7ff,stroke:#6366f1,color:#312e81
    class IdP identity
    class GW,S permission
```

| Item | Step | What happens |
|---|---|---|
| 3.1.1 | Log in | The app sends the user to the identity provider. The provider handles the password, single sign-on (SSO) and multi-factor authentication (MFA), and reads the user's groups and roles from the company directory. |
| 3.1.2 | Get a token | The app receives a short-lived access token, usually valid for minutes, and often a refresh token to get the next one without a new login. |
| 3.1.3 | Call the API | The app sends the access token with each request to the API gateway. |
| 3.1.4 | Gateway check | The gateway verifies the signature with the provider's public keys, and applies rate limits and other protections at the edge. These are coarse checks, such as "is this a valid user for this API?". |
| 3.1.5 | Service check | The service looks at the user's roles, groups or policy rules and decides the detail, such as "may this manager approve this order?". |
| 3.1.6 | Record it | The gateway and the service send their logs to one central place, where security teams search them and set alerts. |

Services also call each other with identities of their own, often over mutual TLS, so a service is not trusted just because it sits inside the network.

### 3.2 Terms

| Item | Term | Plain meaning |
|---|---|---|
| 3.2.1 | OAuth 2.0 and OpenID Connect (OIDC) | The standards for getting a token. OIDC adds "who logged in" on top of OAuth. |
| 3.2.2 | Authorization code flow with PKCE | The usual way an app gets a token for a user without ever seeing the password. |
| 3.2.3 | Access token and refresh token | The access token is sent with each call and is short-lived. The refresh token is kept safely and used only to get a new access token. |
| 3.2.4 | JWKS | The list of the provider's public keys. Our server fetches it from `/jwks.json`. |
| 3.2.5 | RBAC and ABAC | Role-based access control gives permissions to roles such as "manager". Attribute-based control uses rules over things like department, amount or time. |
| 3.2.6 | mTLS | Both sides present certificates, so two services prove who they are to each other. |
| 3.2.7 | SIEM | A central tool that collects logs from many systems and raises alerts. |
| 3.2.8 | `WWW-Authenticate` header | The header a server adds to a `401` or `403` to say what is needed. Ours carries `resource_metadata` and `scope`, and an `error` code for a bad token or a missing scope. |
| 3.2.9 | Protected resource metadata (RFC 9728) | A public page on the API that names the identity provider for it. Our `/.well-known/oauth-protected-resource` is this page. |
| 3.2.10 | Authorization server metadata (RFC 8414) | A public page on the provider that lists its login page, token address and keys. Ours lists only `issuer` and `jwks_uri`. |
| 3.2.11 | Client credentials flow | How a program with no user gets a token: it sends its own client id and secret to the token address. |

### 3.3 When there is no token

A missing token is not an error the user has to fix. It starts the login.

```mermaid
sequenceDiagram
    participant A as App
    participant G as API gateway
    participant P as Identity provider
    A->>G: request with no token
    G-->>A: 401 and WWW-Authenticate
    A->>G: read the resource metadata
    G-->>A: which provider to use
    A->>P: read the provider metadata
    P-->>A: login page, token address, keys
    A->>P: send the user to log in
    P-->>A: authorization code
    A->>P: code plus PKCE proof to the token address
    P-->>A: access token and refresh token
    A->>G: same request with the Bearer token
    G-->>A: 200
```

| Item | Step | What happens |
|---|---|---|
| 3.3.1 | The gateway refuses | It answers `401` and says where to start. The service behind it never sees the request. |
| 3.3.2 | The app finds the provider | It reads the resource metadata that the `401` points to, then the provider's own metadata, which lists the login page and the token address. |
| 3.3.3 | The user logs in | The app sends the browser to the login page. The provider handles the password, SSO and MFA, then sends back an authorization code. |
| 3.3.4 | The code becomes a token | The app sends the code with a PKCE proof. Before the login it made a random secret and sent only a hash of it, and now it sends the secret itself, so a stolen code is useless to anyone else. |
| 3.3.5 | The token arrives | An access token that lives for minutes, and often a refresh token. |
| 3.3.6 | The app retries | It sends the same request with the token. The gateway checks the signature, issuer, audience, expiry and permission, as in 2.2.3 and 2.2.4. |

### 3.4 Other cases

| Item | Situation | Answer | What the app does |
|---|---|---|---|
| 3.4.1 | No token | `401` | Starts the login in 3.3. |
| 3.4.2 | Token expired | `401` with `invalid_token` | Uses the refresh token to get a new one without asking the user. If that fails, the user logs in again. |
| 3.4.3 | Valid token, missing permission | `403` | Shows "not allowed". Logging in again would not help. |
| 3.4.4 | A program with no user | `401` | Gets a token with the client credentials flow (3.2.11). |

Around these, the usual practice is:
- **Public paths:** a short list, such as health checks and the login callback, skips the token check.
- **Anonymous traffic:** it is rate-limited by IP address.
- **Repeated `401`s:** they are logged and alerted on.
- **Error bodies:** they stay generic and do not say which check failed.

## 4. Side by side

| Item | Topic | This project | Typical enterprise |
|---|---|---|---|
| 4.1 | Login | None. A command makes a token. | Login page, SSO, MFA |
| 4.2 | Who issues tokens | Our small issuer, one RSA key in `.auth/issuer-key.json` | A managed identity provider, with managed and rotated keys |
| 4.3 | Token life | One hour, no refresh | Minutes, with refresh tokens |
| 4.4 | Who checks the token | The MCP server itself | The gateway, then the service |
| 4.5 | Permissions | Scopes chosen when the token is made, matched to a fixed tool table | Roles and groups from the directory, plus policy rules |
| 4.6 | Ending access | Not possible before the token expires | The provider can end a session or revoke a token |
| 4.7 | Audit | JSON lines on stderr | Central logging and alerting |
| 4.8 | Default | Off (`AUTH_REQUIRED=1` turns it on) | Always on |
| 4.9 | A request with no token | `401` with a pointer. No login follows, so you run a command and paste the token (2.6). | `401`, then the app starts the login, gets a token and retries (3.3). |

Both setups share one idea: the party that proves identity (the issuer or provider) is separate from the party that decides access (the server). That is why the MCP server never holds a private key.

## 5. Moving to a real identity provider

I have not tried this. These are the things that would need attention:

- **Addresses.** Set `ISSUER_URL` to the provider, and set `MCP_SERVER_URL` to the address the provider puts in the token's `aud`.
- **Token format.** `bearerAuth` accepts only RS256 tokens and reads `scope` as one space-separated string. A provider may use another algorithm or put permissions in a different claim, so check what its tokens contain.
- **Scopes.** Map the provider's scopes or roles to `weather:use`, `review:read` and `review:run`, or change the table in [scopes.ts](../packages/server/src/auth/scopes.ts).
- **Client login.** A client that does OAuth discovery needs the provider's metadata to include the authorize and token endpoints, which our issuer does not have.

## 6. Where to look

| Item | File | What it holds |
|---|---|---|
| 6.1 | [issuer.ts](../packages/server/src/auth/issuer.ts), [issuer-cli.ts](../packages/server/src/auth/issuer-cli.ts) | The key pair, token signing, `/jwks.json`, and the `pnpm issuer` commands. |
| 6.2 | [resource-metadata.ts](../packages/server/src/auth/resource-metadata.ts) | The public `/.well-known/oauth-protected-resource` routes. |
| 6.3 | [middleware.ts](../packages/server/src/auth/middleware.ts) | `bearerAuth`, the token check. |
| 6.4 | [scopes.ts](../packages/server/src/auth/scopes.ts) | The tool-to-scope table and `scopeGuard`. |
| 6.5 | [http-guards.ts](../packages/server/src/http-guards.ts) | The Origin check, the size limit and the rate limit. |
| 6.6 | [audit.ts](../packages/server/src/audit.ts) | The audit log. |
| 6.7 | [http.ts](../packages/server/src/http.ts) | The order of the guards, and the session owner check. |
| 6.8 | [config.ts](../packages/server/src/config.ts) | `AUTH_REQUIRED`, `ISSUER_URL` and the production rule. |

How to use a token with each client: [connecting-clients.md, section 10](connecting-clients.md#10-using-tokens-stage-9). The builds behind this page: [Stage 9](branches/17-stage-9-authentication.md) and [Stage 10](branches/20-stage-10-authorization-hardening.md).

The 46 tests in `auth-issuer`, `auth-middleware`, `auth-scopes`, `audit` and `http-guards` passed when this page was written.
