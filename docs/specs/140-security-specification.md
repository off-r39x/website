---
spec_id: SPEC-140
title: Security Specification
version: 2.13.0
status: provisional
depends_on:
  - SPEC-000
  - SPEC-010
  - SPEC-020
  - SPEC-030
  - SPEC-060
  - SPEC-070
  - SPEC-080
  - SPEC-100
  - SPEC-110
  - SPEC-120
  - SPEC-130
related_specs:
  - SPEC-040
  - SPEC-050
  - SPEC-090
  - SPEC-150
  - SPEC-160
  - SPEC-170
  - SPEC-180
  - SPEC-200
---

# 140 Security Specification

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるSecurity Architecture、Trust Boundary、Threat Model、Authentication / Session security、Authorization enforcement、Browser / React SPA security、Hono API security、CSRF / CORS、XSS / Content security、Security Header、Neon PostgreSQL access control、Secret / Key management、Stripe / ZeptoMail / Webhook security、Ticket / QR token protection、Administrator / Staff privileged operation security、Personal Data minimization、rate limit / abuse protection、error disclosure、environment separation、およびsecurity failure時のFail Closed behaviorを定義する。

本書は **Security Control / Security BoundaryのCanonical Owner** である。

本書は次を変更しない。

- `SPEC-060` のAuthentication State、Role Assignment、Operational Role、Capability Matrix
- `SPEC-070` のOrder / Payment / Refund lifecycle
- `SPEC-080` のTicket / QR Payload / Check-in semantics
- `SPEC-100` のDatabase physical schema / state / constraint
- `SPEC-110` のAPI endpoint / namespace / request / response / error envelope
- `SPEC-120` のNotification Domain / Processing State / Email lifecycle
- `SPEC-130` のAdministrator / Staff Page / Route / UX contract
- `SPEC-010` のSystem Boundaryと `INV-010-01〜10`

Security Controlを理由として、Client申告RoleをAuthorityへ昇格させる、Administratorをgeneric superuserへする、Public Referenceをcredentialへする、Browser / React SPAからBusiness Databaseを直接更新する、Provider result unknownを成功扱いする等の上流変更を行ってはならない。

本書はMVP、Step1、Step2、初期リリース等でSecurity Controlを分断しない。長期運用される完成システムのSecurity baselineを定義する。

---

## 2. Canonical Scope

本書は少なくとも次をCanonicalに所有する。

- protected assetとsecurity objective
- trust boundaryとthreat / abuse case
- Authentication token verificationとSession / Cookie policy
- Authorization enforcement / least privilege
- Browser / React SPA security
- Hono API transport / request security
- CSRF / CORS
- XSS / Public Content / HTML rendering policy
- Security Header / HTTPS / cache control
- Database principal / grants / direct access防止
- SQL injection / identifier injection防止
- Secret classification / storage reader boundary / rotation policy
- Stripe Checkout / Webhook / Refund security
- QR Token HMAC / encryption / key version / rotation
- scanner input security
- ZeptoMail / Email / webhook security
- Administrator / Staff privileged operation security
- Personal Data minimization / masking / copy boundary
- rate limit / enumeration / brute-force resistance
- error disclosure / redaction
- dependency / third-party integration security
- security configuration validation
- security failure時に許可してはならないoperation
- Security Acceptance Criteria

以下は本書のCanonical Ownerではない。

- Audit Event schema / metric taxonomy / monitoring event taxonomy: `SPEC-160`
- retry回数 / backoff sequence / timeout recovery runbook / reconciliation runbook: `SPEC-150`
- deployment command、DNS、hosting wiring、Secret storeの製品別設定手順: `SPEC-180`
- Test case catalog: `SPEC-170`

ただし、Security Controlが安全に評価できない場合の**禁止事項とFail Closed結果**は本書で定義する。

---

## 3. 依存仕様と採用理由

| Spec | 本書が直接利用するCanonical contract |
|---|---|
| `SPEC-000` | Canonical Owner、`depends_on`、Upstream Change Request、未決定事項決定規則 |
| `SPEC-010` | System Boundary、Trust Boundary原則、System of Record、`INV-010-01〜10` |
| `SPEC-020` | `FR-AUTH-*`, `FR-ADM-*`, `FR-STF-*`, `FR-EML-*`, `FR-XFN-*` とPayment / Ticket / Goods関連要件 |
| `SPEC-030` | Domain Entity / Ownership / State / Business Rule / `DI-030-*` |
| `SPEC-060` | Authentication State、Session責務、Role / Capability、Ownership、Role revoke |
| `SPEC-070` | Stripe Checkout / Webhook / Payment / Refund / Unknown Result / idempotency |
| `SPEC-080` | QR format、Token lifecycle、Check-in、single-use、rotation |
| `SPEC-100` | `app` schema、DB physical columns、QR protected fields、constraint / transaction |
| `SPEC-110` | `/api/v1`、namespace、Hono RPC、Zod、error、size limit、idempotency、server operation |
| `SPEC-120` | ZeptoMail / Notification / recipient resolution / Email support persistence / webhook |
| `SPEC-130` | `/admin/*`, `/staff/*`, high-risk action、Minimal Staff Data、Admin/Staff Handoff semantics、authoritative read/filter、recovery UI wiring |

`SPEC-040`, `SPEC-050`, `SPEC-090` はUser Flow / general Page / Karaoke business detailの関連仕様である。本書は、それらのCanonical stateやPageを再定義しない。

### 3.1 SPEC-130 Canonical operation familyの適用

`UCR-130-001` / `002` / `003` / `004` / `006`、`UCR-150-001` / `UCR-150-002`（`SPEC-130` 該当範囲）、および `UCR-170-001` が要求したCapability / API / query / recovery operation / Operation IDはCanonical化済みであり、本書の同じSecurity Controlを適用する。`UCR-130-005`（Operational query index）のみ `DEFERRED_NONBLOCKING` として残す。

本書は次のoperation familyをCanonicalとして扱い、各contractの詳細（route / schema / capability / precondition）は `SPEC-060` / `SPEC-110` / `SPEC-120` / `SPEC-130` をexactに参照する。本書はroute / schema / capability / stateを再定義しない。

- 販売条件Capability `entry_sales.manage` / `karaoke_sales.manage`（`SPEC-060`）と、対応する `SPEC-110 §48.1 / §48.2` のoperationには、Request時点のactive `ADMINISTRATOR` Role Assignmentとrequired Capabilityのserver-side再評価を要求する。
- Admin / Staff Goods Handoff（`API-STF-GDS-001〜002` / `API-ADM-HOF-001〜003`、`SPEC-110 §40 / §48.4`）には、Admin/Staff capability分離、PII最小化、server current `PENDING` + `FULFILLABLE` precondition、generic state input禁止を適用する。
- Admin authoritative read / filter contract（`SPEC-110 §41 / §48.3`）には、authorization後のserver-side queryとcode-defined allowlist / canonical sortを要求し、public APIやbrowser cacheで代用しない。
- Recovery command `API-ADM-REC-003〜007`（`SPEC-110 §48.5`）には、operation-specific `recovery.exception.execute` authorization、same Business Cause / provider key、secret / provider raw body非返却を適用する。
- 全canonical method / pathのOperation IDは `SPEC-110` が所有し、log / audit / correlationは同IDをexactに使用する。

既にCanonical化されたoperationを「未反映」または「存在しない」として扱わない。今後追加されたoperationにも同じSecurity Controlを適用する。

---

## 4. Canonical Security Terms

| Term | 意味 |
|---|---|
| Protected Asset | 漏えい、改ざん、破壊、重複実行、権限外利用から守る対象 |
| Trust Boundary | 一方の入力をAuthorityとして信頼する前に検証が必要となる境界 |
| Browser-facing Boundary | BrowserとReact SPA間の境界 |
| Business API Boundary | Browser内のReact SPA等のcallerとHono API間の境界。SPAをtrusted serverとみなさない |
| Provider Webhook Boundary | Stripe / ZeptoMailからHono APIへ到達する署名付き外部入力境界 |
| Authorization Principal | `SPEC-060` のverified Auth Subject + Business Profile + current Role Assignment |
| Security Fail Closed | Security条件を安全に評価できない場合、権限や成功を推測せずoperationを拒否すること |
| Sensitive Data | Session token、Secret、raw QR token、recipient Email等、漏えい時にsecurity / privacy影響がある値 |
| Secret | Clientへ公開せず、特定runtimeだけが読めるcredential / cryptographic key |
| High-risk Operation | Refund、Reservation cancellation、QR rotation、Role mutation等、誤実行または乗っ取り時の影響が大きいoperation |
| Provider Result Unknown | Provider side effectの成功 / 失敗を安全に断定できない状態 |
| Security Configuration | Origin、Host、key version、Secret、rate limit等、Security Controlを成立させるserver-side設定 |
| Redaction | Client / log / operational viewからsecret / PII /内部detailを除去またはmaskすること |

---

## 5. Rule ID体系

本書のNormative Ruleは次のPrefixを使用する。

| Prefix | Category |
|---|---|
| `SEC-TRU-*` | Trust Boundary / Threat Model |
| `SEC-AUTH-*` | Authentication / Session / Cookie |
| `SEC-AZ-*` | Authorization / least privilege |
| `SEC-WEB-*` | Browser / React SPA / CSP / Security Headers |
| `SEC-API-*` | API / CORS / CSRF / request security |
| `SEC-DB-*` | Database / SQL / credential boundary |
| `SEC-KEY-*` | Secret / cryptographic key management |
| `SEC-PAY-*` | Stripe / Payment / Refund |
| `SEC-QR-*` | Ticket / QR token protection |
| `SEC-EML-*` | ZeptoMail / Email |
| `SEC-ADM-*` | Administrator / Staff privileged operation |
| `SEC-PII-*` | Personal Data / masking / redaction |
| `SEC-ABU-*` | Abuse / rate limit / enumeration |
| `SEC-DEP-*` | Dependency / third-party integration |
| `SEC-ERR-*` | Security failure / error disclosure |

同一Rule IDを別の意味へ再利用してはならない。

---

# Part I — Security Objective / Threat Model

## 6. Protected Assets

本システムの主要Protected Assetを次とする。

| Asset | Security objective |
|---|---|
| Neon Auth Session / access / refresh material | 本人以外が再利用できないこと、Client JSやlogへ不必要に露出しないこと |
| Business Profile / Ownership relation | 別人への付け替え、IDOR、enumerationを防止すること |
| Role Assignment / Capability | Client申告、古いSession、UI stateから権限昇格できないこと |
| Order / Payment / Refund | 金額改ざん、二重確定、二重Refund、fake provider eventを防止すること |
| Entry / Karaoke Ticket | 未支払権利の有効化、重複発行、無断取消を防止すること |
| QR raw token / protection key | bearer token漏えいとDB漏えいからの一括復元を抑制すること |
| Check-in / Goods Handoff | 二重成立、Staff権限外操作、scanner input改ざんを防止すること |
| Karaoke Slot / Reservation | Slot二重販売、無権限取消、再販売禁止rule迂回を防止すること |
| Notification Request / recipient snapshot | 宛先すり替え、blind resend、Email PII漏えいを防止すること |
| Public Content | stored / reflected XSS、unsafe URL、権限外publishを防止すること |
| Database | Browser direct access、SQL injection、過剰DB principal privilegeを防止すること |
| Server Secrets | source control / Client bundle / log / nonproductionへ露出しないこと |
| Operational history | Security障害を理由に確定済み履歴を消失させないこと |

**SEC-TRU-001:** Confidentiality、Integrity、Availabilityのうち、金銭・権利・Role・Check-in・WebhookのIntegrityを最優先し、Availability障害時にIntegrity Controlを無効化して継続運転してはならない。

**SEC-TRU-002:** Security failureを回避するために認証・署名・CSRF・Domain precondition・DB constraintのいずれかを一時的にskipするfallbackを実装してはならない。

## 7. Trust Boundary

Canonical data flowは次とする。

```text
Browser
  -> HTTPS -> React SPA / Cloudflare Pages
  -> HTTPS + Bearer Auth -> Hono API / Railway
  -> TLS -> Neon PostgreSQL

Browser / React SPA <-> Neon Auth
Hono API <-> Neon Auth
Hono API <-> Stripe
Hono API / Email Worker <-> ZeptoMail

Stripe -> HTTPS signed webhook -> Hono API
ZeptoMail -> HTTPS signed webhook -> Hono API
```

### 7.1 Boundary rules

**SEC-TRU-003:** Browser inputは、認証状態、Role、owner、price、payment result、inventory、Slot availability、QR validity、Notification recipientのAuthorityではない。

**SEC-TRU-004:** React SPAはBrowser内のpresentation layerであり、trusted server / BFF / 最終Authorization Authorityではない。Hono APIはprotected requestごとにPrincipalとCapability / Ownershipを再評価する。

**SEC-TRU-005:** Stripe / ZeptoMailからのHTTP requestは、署名検証前はInternet上の任意requestと同じuntrusted inputとして扱う。

**SEC-TRU-006:** Business Database rowはSystem of Recordであるが、DB rowを取得できたこと自体はAuthorization successではない。

## 8. Threat Actor / Abuse Case

最低限、次を想定する。

| Threat actor / abuse | Defense boundary |
|---|---|
| 未認証Internet attacker | HTTPS、rate limit、validation、no CORS trust、webhook signature |
| 認証済み一般利用者によるIDOR | owner-safe query、404 masking、Server-side Principal |
| Session cookie窃取を狙うattacker | HttpOnly / Secure / CSP / CSRF / short access token |
| Staff account compromise | Role-specific capability、Minimal Staff Data、rate limit、current role evaluation |
| Administrator account compromise | operation-specific capability、high-risk confirmation、idempotency、Business Rule保持 |
| Client改ざん / DevTools | Zod、allowlist、price / role / owner再導出 |
| Stored XSS投稿 | plain-text content contract、escaping、CSP |
| Webhook spoof / replay | raw-body signature、timestamp tolerance、event dedupe |
| QR screenshot / copied bearer token | 256-bit token、single-use、current Ticket state、rotation |
| Database read leak | QR HMAC + encrypted token material、Secret分離、PII minimization |
| Duplicate / replay request | Domain Business Cause、DB unique、Idempotency-Key、current state |
| Host header poisoning / open redirect | configured base URL / host allowlist / safe continuation |
| SQL / identifier injection | Zod allowlist、Drizzle parameterization、raw SQL restrictions |
| Dependency compromise | lockfile、integrity、secret boundary、dependency review |

**SEC-TRU-007:** Insider / compromised privileged accountを「trustedだからvalidation不要」と扱わない。Administrator / Staff inputも通常Client inputと同じValidationを受ける。

---

# Part II — Authentication / Session Security

## 9. Authentication input / token verification

`SPEC-110` のprotected APIは `Authorization: Bearer <access-token>` を使用する。

**SEC-AUTH-001:** Hono APIはprotected requestごとにNeon Auth access tokenをServer-sideで検証する。JWT payloadをdecodeしただけの処理をAuthenticationとみなしてはならない。

検証はNeon Authが現在提供する公式server verification方式または等価な標準JWT verificationを使用し、最低限次を成立させる。

1. signatureがtrusted key / JWKSにより有効
2. expected issuerがenvironment設定とexact match
3. expected audienceを使用する構成ではaudienceがexact match
4. `exp` が現在時刻より後
5. `nbf` が存在する場合は現在時刻が到達済み
6. `sub` が正規Auth Subjectとしてparse可能
7. `alg=none` およびSecurity Configuration外のalgorithmを拒否
8. verification keyをuntrusted token headerの任意URLから取得しない

JWKS URL / issuer / audienceはenvironment-specific server configurationとし、Client input / Host headerから組み立てない。

**SEC-AUTH-002:** key取得cacheは許可するが、署名検証失敗時に「cacheが古いかもしれない」という理由でtokenをacceptしてはならない。必要ならtrusted JWKSを再取得して一度だけ再検証し、それでも成立しなければFail Closedとする。

**SEC-AUTH-003:** Email確認がrequiredなoperationでは、`SPEC-060` のEmail verified stateをNeon AuthのServer-side authorityから確認する。Client-visible email string、Business Profile、Stripe Emailをverification根拠にしない。

## 10. Access token lifetime / refresh boundary

**SEC-AUTH-004:** Production Neon Auth access token lifetimeは **900秒（15分）** をSecurity baselineとする。Environmentがこれより長いaccess token lifetimeを設定してはならない。

Session refreshは `SPEC-060 AR-SES-006` に従いBrowser / React SPAのNeon Auth integrationが担う。Hono APIはBusiness request処理中に長期Session lifecycleを所有しない。

**SEC-AUTH-005:** expired tokenをgrace periodでBusiness operationへ通してはならない。refresh成功後に新しいaccess tokenをHono APIが改めて検証する。

**SEC-AUTH-006:** Session / refresh credential / Password Credentialを本システム所有の`app` / `auth_read`へ保存してはならない。同一DBのProvider管理`neon_auth`をアプリケーションのCredential storeとして管理・複製しない。

## 11. Cookie Policy

Neon Auth由来のSession materialを保持するCookieは次を満たす。

| Attribute | Canonical policy |
|---|---|
| `Secure` | **MUST true**。ProductionでHTTP送信禁止 |
| `HttpOnly` | **MUST true** for Provider Session credential。業務API用JWTはCookieへ複製せずメモリーのみ |
| `SameSite` | **Lax** |
| `Path` | `/` |
| `Domain` | **設定しない**。host-only cookie |
| Expiry | Provider session lifetimeと整合。不要なpermanent cookie化禁止 |

**SEC-AUTH-007:** Session credentialを`localStorage`、`sessionStorage`、IndexedDB、URL query、URL fragment、HTML hidden fieldへ複製してはならない。

**SEC-AUTH-008:** Browserの業務requestはReact SPAからRailway HonoへBearer JWTを直接送る。Neon SDKの `authClient.token()` で得たAPI用JWTだけをJavaScriptのメモリー内に保持し、Cookieの秘密値・refresh credential・Session tokenを読み出して流用しない。JWTは最大900秒とし、再読込・Logout・Session失効時に破棄する。JWTをWeb storage / URL / log / HTML / shared cacheへ複製しない。

**SEC-AUTH-009:** Auth callback / refresh等でCookieを更新するresponseも`Cache-Control: no-store`とし、Session credentialをshared cacheへ保存させない。

## 12. Session fixation / login / logout

**SEC-AUTH-010:** Login成功、Password reset completion、Session recovery等、Guest / recovery contextからauthenticated Sessionへ遷移する時点で、pre-authentication Session credentialを再利用せず、Neon Authが新たに成立させたSessionへ置換する。

**SEC-AUTH-011:** Login成功 / Logout完了時にはProviderのSession / CSRF lifecycleへ従い、古いAPI JWTとprotected cacheを破棄する。静的SPAにCSRF署名用Secretを配布しない。

**SEC-AUTH-012:** LogoutではBrowser側Session Cookieを削除し、Neon Authの正規logout処理を実行する。Logout request失敗を「server session revoke済み」と偽装しない。

発行済みJWTはLogout / Session revokeだけで即時失効するとは保証しない。発行から最大15分の残存を許容し、その間も現在のIdentity / Email確認、Role / OwnershipをAPIで検証する。残存JWTを15分経過後に受理したり、Session revoke成功を全JWT即時無効と表示したりしてはならない。

**SEC-AUTH-013:** Logout後の `/mypage/*`, `/admin/*`, `/staff/*` のresponse再利用を防ぐためprotected HTML / API responseは`no-store`とする。BFCache復元が起きたClientはsensitive contentを操作可能にする前にSessionをServer-sideで再検証し、無効なら即時にAuthentication Gateへ遷移する。

## 13. Privileged session freshness

本システムは、`SPEC-060` に存在しない新しいstep-up Authentication StateをSPEC-140から追加しない。

**SEC-AUTH-014:** Refund、Reservation cancellation、QR rotation、Role Assignment、Notification recoveryを含むHigh-risk Operationは、通常Sessionに加えて**当該Requestでのfresh server-side token validation + current Role Assignment再評価**を必須とするが、Password再入力 / MFA等の独自step-upを本versionでは要求しない。

理由は、step-upを追加すると `SPEC-060` のAuthentication State / User Flow変更を必要とするためである。将来step-upを導入する場合はUpstream Change Requestとして `SPEC-060` を先に変更する。

**SEC-AUTH-015:** `SEC-AUTH-014` は古いRole snapshotを許可する意味ではない。privileged requestは毎回Business Databaseのcurrent `ACTIVE` Role Assignmentを評価する。

## 14. Password / Auth entry security boundary

Credential lifecycleはNeon AuthがSystem of Recordである。

**SEC-AUTH-016:** 新規Password設定 / reset時にWeb UIは **12文字以上128文字以下** を要求する。Passwordをtrim、case-fold、Unicode normalizationして別値へ変換してはならない。

**SEC-AUTH-017:** Password compositionとして「英大文字・記号を必ず1つ」等の固定複雑性ruleは追加しない。長さを優先し、Neon Authが提供する漏えいPassword / bot / abuse protection機能が利用可能な場合はProductionで有効化する。

**SEC-AUTH-018:** Password、Password reset token、Email verification tokenをapplication log、Business Database、analyticsへ記録しない。

**SEC-AUTH-019:** Auth entry pointのapplication側rate limitはPart XIIIを適用する。Neon Auth provider endpoint自体のabuse protectionはprovider側controlも有効化し、application側rate limitだけでProvider endpointを保護したとみなさない。

---

# Part III — Authorization / Least Privilege

## 15. Canonical authorization sequence

Protected Hono APIは、`SPEC-060` / `SPEC-110` を次の順序で実装する。

1. request syntax / sizeの安全な受理
2. Authentication token verification
3. Email verified check
4. Auth Subject取得
5. Business Profile resolution
6. owner relationまたはcurrent Role Assignment + Capability
7. Domain precondition / current state
8. idempotency / concurrency control
9. Business effect

**SEC-AZ-001:** UI route guard、Navigation非表示、Client-side capability cacheはUXでありAuthorizationではない。

**SEC-AZ-002:** `user_id`, `auth_subject`, `profile_id`, `role`, `permission`, `customer`, owner fieldをClient authorityにしない。

**SEC-AZ-003:** Public Referenceはaddressing inputでありAuthorization credentialではない。

## 16. Namespace authorization

| Namespace | Security boundary |
|---|---|
| `/api/v1/public/*` | Authentication不要。Server-sideで公開可能Dataだけをfilter |
| `/api/v1/self/*` | verified Session + Business Profile。owner-safe lookup |
| `/api/v1/staff/*` | verified Session + active `STAFF` + operation-specific Capability |
| `/api/v1/admin/*` | verified Session + active `ADMINISTRATOR` + operation-specific Capability |
| `/api/v1/webhooks/*` | Neon AuthではなくProvider signature。Browser credentialで代用不可 |

**SEC-AZ-004:** `ADMINISTRATOR` は `STAFF` を自動継承しない。

**SEC-AZ-005:** `Customer` をRoleとして保存・評価しない。

**SEC-AZ-006:** AdministratorもDomain Business Rule / System Invariantを通常operationで迂回できない。

## 17. Ownership / existence leakage

**SEC-AZ-007:** Owner限定resourceはPublic Referenceとverified owner relationを同一Server-side query条件または同一transaction内で検証する。

**SEC-AZ-008:** unknown Public Referenceと別Owner resourceはどちらも `404 RESOURCE_NOT_FOUND` とし、existence oracleを作らない。

**SEC-AZ-009:** Admin / Staffのoperation-level Capability denialは、対象resourceを取得・表示する前に判定可能な場合 `403 AUTHORIZATION_DENIED` とし、resource detailを同responseへ含めない。

## 18. Role Assignment security

**SEC-AZ-010:** Role grant / revokeは `role_assignment.manage` を持つactive Administratorのみが実行できる。

**SEC-AZ-011:** Administrator自身への通常self grant / self revokeを許可しない。

**SEC-AZ-012:** 最後のactive Administratorを失わせるmutationは、`SPEC-100` のglobal advisory lock + current active Administrator count再評価を通過しない限り成立させない。

**SEC-AZ-013:** Role revokeは次のprivileged requestから即時に反映し、Session内の古いRole表示やReact SPA cacheをAuthorityにしない。

これはBusiness DBの現在Roleを再評価して該当権限を拒否する契約であり、JWT自体の即時失効を意味しない。署名・期限が有効な残存JWTでも、revoke済みRoleによるprivileged operationは許可しない。

**SEC-AZ-014:** Role grant targetは `SPEC-130` の `target_profile_ref` を使用し、任意Email検索をSPEC-140から追加しない。

## 19. Recovery capability

**SEC-AZ-015:** `recovery.exception.execute` はgeneric superuser bypassではない。API側に明示された個別operation ID、required current state、operation-specific Business Ruleのすべてが成立する場合だけ認可する。

**SEC-AZ-016:** `recovery.exception.execute` を持つことだけで任意SQL、任意state edit、任意Refund amount、check-in override、Role overrideを許可してはならない。

**SEC-AZ-017:** `API-ADM-REC-003〜007`（`SPEC-110 §48.5`）は、それぞれのoperation-specific preconditionがserver current stateで成立する場合だけ `recovery.exception.execute` で認可する。same Business Cause / provider keyを維持し、provider raw body、Secret、raw QR、full Email、Internal IDをresponse / logへ返さず、generic recovery / state mutationを提供しない。

---

# Part IV — Browser / React SPA Security

## 20. HTTPS-only

**SEC-WEB-001:** ProductionのBrowser-facing WebとHono APIはHTTPS onlyとする。HTTP requestはBusiness contentを返さずHTTPSへredirectするかplatform edgeで拒否する。

**SEC-WEB-002:** Production HTML、CSS、script、image、API callに`http://` subresourceを含めない。Mixed Contentを許可しない。

## 21. Content Security Policy

Production HTMLは静的artifactであるため、requestごとのnonceを前提にしない。Viteでbundleした同一originの外部scriptを使用し、不可避な固定inline bootstrapだけにbuild時hashを設定する。artifactとCSP hashの一致をCIで検証する。

Canonical CSPは次をbaselineとする。

```text
default-src 'self';
script-src 'self';
script-src-attr 'none';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob: <EXACT_SPONSOR_IMAGE_ORIGINS>;
font-src 'self';
connect-src 'self' <EXACT_API_AND_AUTH_PROXY_ORIGIN>;
object-src 'none';
base-uri 'none';
frame-ancestors 'none';
frame-src 'none';
form-action 'self';
manifest-src 'self';
worker-src 'self' blob:;
media-src 'self' blob:;
upgrade-insecure-requests;
```

**SEC-WEB-003:** Production `script-src`へ `'unsafe-inline'` または `'unsafe-eval'` を追加してはならない。

**SEC-WEB-004:** third-party analytics、chat widget、external font、tag manager等、上流要件に存在しないoriginをCSPへ予防的にallowlistしない。

**SEC-WEB-005:** Stripe Checkoutはhosted pageへのtop-level navigationとして利用し、Stripe frameを埋め込むために`frame-src`を緩和しない。

**SEC-WEB-006:** `connect-src`のplaceholderは環境のexact API / Auth proxy originへ置換する。Neonの任意origin、`*`、全subdomainを許可しない。Auth SDKはRailway中継を使用する。追加originが必要なら所有者へ仕様変更を確認する。

`img-src` の追加placeholderはSponsor Logoの承認済み用途だけに限り、`SPEC-180` の環境別 `SPONSOR_IMAGE_ALLOWED_ORIGINS` のexact HTTPS originsへ展開する。空集合ならplaceholderを除去し、`https:`／`*`／wildcard subdomainへ緩和しない。APIのURL検証とPages artifactのCSPを同じ設定revisionに結び付ける。これを理由に `script-src`／`connect-src` 等へ画像hostを追加しない。

## 22. Security Headers

Production Web responseは次を送る。

| Header | Value |
|---|---|
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `X-Frame-Options` | `DENY` |
| `Strict-Transport-Security` | `max-age=63072000; includeSubDomains` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Permissions-Policy` | route別Policy |
| `Content-Security-Policy` | §21 |

`Referrer-Policy: no-referrer` は `/account/*`, `/auth/*`, `/purchase/*`, `/mypage/*`, `/admin/*`, `/staff/*` を含む全Production Web responseへ適用し、pathごとの値を設けない。

Hono API JSON responseは最低限次を送る。

```text
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
Content-Security-Policy: default-src 'none'; frame-ancestors 'none'
Strict-Transport-Security: max-age=63072000; includeSubDomains
```

**SEC-WEB-007:** HSTSの`includeSubDomains`を使用するため、本システム管理下のProduction subdomainはHTTPS以外で利用してはならない。Deployment wiringは `SPEC-180` が確認する。

### 22.1 Permissions-Policy

通常Page:

```text
camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=()
```

`/staff/check-in/entry` と `/staff/check-in/karaoke` のcamera scanner Pageだけ:

```text
camera=(self), microphone=(), geolocation=(), payment=(), usb=(), serial=()
```

**SEC-WEB-008:** Admin Page、Mypage、Public Pageへcamera permissionを広げない。

SPAのclient-side navigationだけではdocumentのPermissions-Policyは更新されない。scanner Pageへ入るとき・出るときは対象URLへdocument navigationし、対応する静的response headerを適用する。全SPAへcameraを許可するfallbackをしない。

## 23. Cache / source map / error page

**SEC-WEB-009:** `/account/*`, `/auth/*`, `/purchase/*`, `/mypage/*`, `/admin/*`, `/staff/*`、Order status、QR payload response、Session mutation responseは:

```text
Cache-Control: no-store, private, max-age=0
Pragma: no-cache
```

を使用する。

Browser-facing Webの静的応答では、本規則の適用をRequest pathの表記（percent-encoding、大文字小文字、末尾slash、連続slash等）に依存させない。静的hostのheader規則が、Routerが画面を解決するpathと同じ表現で照合されることを前提にせず、上記の `Cache-Control` / `Pragma` をcontent-hash付きの静的asset以外の全応答へ適用する。

**SEC-WEB-010:** Public Event / FAQ / Announcement等はBusiness stateに応じてcacheしてよいが、personalized / role-specific payloadをpublic cache keyへ混入させない。Browser-facing Webの静的応答（HTML、SPA fallback、404、content-hash付き以外の静的asset等）には本規則のcache許可を適用せず、SEC-WEB-009のBrowser-facing Web静的応答に関する段落に従う（Browser-facing Webの静的応答でcache対象になるのは、content-hash付きの静的assetだけである）。本規則の許可は、Browser-facing Webの静的応答以外のresponse（Hono APIのPublic read response等）のうち、SEC-WEB-009その他no-storeを定める規則の対象外のものに適用する。

**SEC-WEB-011:** Production browser source mapをpublicly downloadableにしない。Observability用source mapを保持する場合はprivate artifactとして扱い、公開Web assetへ配置しない。

**SEC-WEB-012:** Production error pageへstack trace、environment variable、filesystem path、SQL、provider response bodyを表示しない。本規則は利用者へ表示する画面（DOMのtextと属性）を対象とし、Browser consoleへの出力を対象に含めない。これはapplication codeがconsoleへstack trace等を出力してよいことを意味しない（application codeのlog出力の制限は `SPEC-190` DEV-OBS-001 / §30 が定める）。

## 24. Open redirect / Host header

**SEC-WEB-013:** Continuation Intentはrelative pathのみ許可する。次を拒否する。

- schemeを持つURL
- `//` で始まるnetwork-path reference
- backslashを含むpath
- username / password component
- control character
- percent decode後に上記禁止形へなる値
- `/admin/*`, `/staff/*` へRole確認をskipして直接通す値

最終redirect前に再parseし、同一origin pathであることを再確認する。

**SEC-WEB-014:** Server-generated absolute URLは`APP_BASE_URL`等のtrusted configurationから生成し、incoming `Host`, `X-Forwarded-Host`, query parameterをAuthorityにしない。

**SEC-WEB-015:** configured canonical host以外のProduction Host headerはBusiness page生成前に拒否またはcanonical hostへredirectする。

## 25. Dangerous URL scheme

**SEC-WEB-016:** User / Admin入力をlink destinationへ利用する場合、`javascript:`, `data:`, `vbscript:`, `file:` その他non-HTTPS schemeをrejectする。Public ContentはPart Vのplain-text contractを使用し、任意URL auto-linkificationを行わない。

**SEC-WEB-026:** Sponsor Logoの画像・リンクURLはWHATWG URL相当でparseしたabsolute HTTPS URLのみとする。userinfo、非標準port（443以外）、query、fragment、IP literal、localhost／`.local` host、制御文字を拒否し、credential・署名付き期限URLを保存しない。hostは正規化したASCIIの完全一致で比較し、画像originは環境allowlistに必須一致、任意リンクは公開HTTPSの外部URLに限定する。名称はescaped plain textでありraw HTMLとして実行しない。API／workerはURLのHEAD／GET／proxy／thumbnail生成を行わず、SSRF経路を作らない。Browser画像は `referrerpolicy="no-referrer"`、外部リンクは `rel="noopener noreferrer"` を適用する。URL更新と公開時に再検証し、CSPで許可されない画像は読み込み成功と偽装しない。

---

# Part V — XSS / Public Content Security

## 26. Public Content format

上流仕様にrich HTML / Markdown requirementが存在しないため、Event、FAQ、Announcementの管理本文は**plain text first**をCanonicalとする。

**SEC-WEB-017:** Event summary、venue details、access information、participant notices、FAQ question / answer、Announcement title / bodyをraw HTMLとして解釈しない。

**SEC-WEB-018:** Markdown parserを導入せず、`<script>`, `<img onerror>`, Markdown link syntax等は入力文字列として保存できても、表示時はescaped textとしてrenderする。

**SEC-WEB-019:** `dangerouslySetInnerHTML`、raw DOM insertion、HTML sanitizer依存のrich content rendererをPublic Content表示へ使用しない。

**SEC-WEB-020:** 改行表示が必要な場合はtext node + CSS (`white-space`) またはsafe line splittingで表現し、HTML string生成で改行を挿入しない。

## 27. Admin preview

**SEC-WEB-021:** Admin Public Content previewは公開画面と同じescape / renderer componentを使用する。Previewだけraw HTMLを有効にしない。

**SEC-WEB-022:** Preview contentを`srcdoc`, unsandboxed iframe, Blob HTML documentへ流し込まない。

**SEC-WEB-023:** Publication State変更はXSS sanitizationの代替ではない。`DRAFT`でもAdmin Sessionを攻撃できるため同じescapingを適用する。

## 28. Reflected XSS

**SEC-WEB-024:** query / path / validation errorのClient表示ではReact text interpolation等のescaped contextを使用し、入力値をHTML stringへ連結しない。

**SEC-WEB-025:** request URL、search keyword、Public Referenceをmeta tag / script block / inline event handlerへ未escapeで挿入しない。

---

# Part VI — CSRF / CORS

## 29. Browser-to-Railway CSRF model

Canonical Browser business flowは `Browser（React SPA） -> Railway Hono API` である。業務APIの認証は明示Bearer JWTのみとし、Cookieで認証する認証中継と分離する。

### 29.1 Cookie認証とBearer認証の分離

**SEC-API-001:** Cookieを使用する `/auth/*` の状態変更はNeon Provider protocolのCSRF対策とexact Origin検証を必須とする。OAuth callbackはProviderのstate等を含む正規検証による例外であり、汎用Origin bypassにしない。業務mutationはCookieを認証根拠にせず、JWTとOriginを検証する。静的SPAに旧Web BFF用のCSRF Secret / Cookie発行serverを置かない。

**SEC-API-002:** CSRF tokenはAuthentication credentialではない。漏えいしても単独でUser identityを成立させない。

**SEC-API-003:** 認証中継はProviderのCSRF token / stateを無効化・固定化しない。Cookie / redirectの書換えがProviderの検証を失わせないことをcontract testで確認する。

### 29.2 Origin / Fetch Metadata

State-changing requestでは次も要求する。

- `Origin` がconfigured canonical Web originとexact match
- Browserが `Sec-Fetch-Site` を送る場合、構成に対応した `same-origin` / `same-site` を要求し、通常のSPA mutationで `cross-site` を許可しない。same-siteだけでは信頼せずOriginもexact照合する
- `Sec-Fetch-Mode` / `Sec-Fetch-Dest` はoperationに不整合なnavigation / embedをreject可能

**SEC-API-004:** `Origin`欠落を無条件allowしない。Browser UI mutationでOriginを取得できないlegacy clientを標準対応しない。

**SEC-API-005:** CSRF / Origin failureは `403` とし、Hono business mutationを呼ばない。

## 30. Hono API CORS

Hono APIの`/public`, `/self`, `/staff`, `/admin` business routeはBrowser SPAからのcross-origin requestを受ける。環境ごとに正規Web originだけをexact allowlistし、`Authorization`、Content-Type、canonical idempotency / correlation headerと必要methodだけを許可する。

**SEC-API-006:** `/api/v1/self/*`, `/api/v1/staff/*`, `/api/v1/admin/*` に `Access-Control-Allow-Origin: *` を付与してはならない。

**SEC-API-007:** credentialed CORS (`Access-Control-Allow-Credentials: true`) をprotected business routeで使用しない。

**SEC-API-008:** Browserからのpreflight `OPTIONS` はBusiness actionを実行せず、allowlistされたorigin / method / headerにはCORS応答する。preflight成功を業務認証の成功にせず、実requestでJWT / authorizationを検証する。

認証中継 `/auth/*` だけは `credentials: include` とexact Web originのcredentialed CORSを許可する。`*`は禁止する。Web / API / Auth proxyは同一親ドメイン・HTTPSのsame-site構成とし、認証Cookieはproxy hostのhost-onlyとする。第三者Cookieを許可しないSafariでも全方式を検証する。Neon trusted domains登録だけでCookie互換性が成立すると扱わない。

Public APIをBrowser direct readへ開放する必要がある場合も、Originはenvironment-specific exact allowlistのみとし、`*`は使わない。Allowlistはscheme + host + portのexact originとする。

## 31. Webhook CSRF boundary

**SEC-API-009:** Stripe / ZeptoMail webhookはBrowser Session Cookieを使用しないためBrowser CSRF tokenを要求しない。代わりにProvider signature verificationを唯一のProvider authentication boundaryとする。

**SEC-API-010:** Webhook routeへCORS success headerを付ける必要はない。Browser Authorization Bearer tokenが存在してもsignature failureをoverrideしない。

---

# Part VII — Hono API Request Security

## 32. Runtime validation / mass assignment

**SEC-API-011:** 全path / query / JSON body / webhook envelopeは `SPEC-110` のZod Runtime Validationを使用する。TypeScript型だけでruntime validationを代替しない。

**SEC-API-012:** `PATCH` / command bodyはoperationごとのallowlisted fieldのみ受け、unknown fieldはstripではなくrejectを標準とする。これにより将来fieldが追加されてもmass assignmentで権限外fieldを更新しない。

**SEC-API-013:** owner ID、Role、state、price、currency、provider ID、check-in actor、created_at等のServer-owned fieldをgeneric object spreadでrepository updateへ渡さない。

## 33. Request size / content type

`SPEC-110` のsize limitを維持する。

| Request | Limit |
|---|---:|
| normal JSON | 64 KiB |
| QR scan body | 4 KiB |
| Stripe raw webhook | 1 MiB |
| ZeptoMail raw webhook | 256 KiB |

**SEC-API-014:** body limitをJSON parse後だけで確認せず、stream / raw body受理段階で超過を停止する。

**SEC-API-015:** JSON endpointは `Content-Type: application/json` を要求し、不正Content-Type、malformed JSON、duplicate ambiguous fieldをBusiness inputとして処理しない。

**SEC-API-016:** QR payloadはcanonical maximum lengthを超える入力をHMAC / DB lookup前にrejectする。`r39x1.<purpose>.<43>` 以外の長大payloadを暗号処理へ渡さない。

## 34. SQL / identifier injection

**SEC-API-017:** Drizzle query builder / `pg` parameterized queryを使用し、valueをSQL string interpolationしない。

**SEC-API-018:** sort column、filter field、table名、column名等のidentifierはClient文字列をquoteして利用するのではなく、code-defined allowlistから選択する。Admin authoritative read / filterは `SPEC-110 §41 / §48.3` のallowlist / canonical sortだけを使用し、public APIやclient cacheで代用しない。

**SEC-API-019:** raw SQLは、Drizzleで表現できないlock / advisory lock / exclusion関連等、`SPEC-100` が必要とする箇所に限定し、parameter placeholderを使用する。

**SEC-API-020:** SQL error message / SQLSTATE raw detailをClientへ返さない。

## 35. HTTP method / request semantics

**SEC-API-021:** `GET` / `HEAD`でDomain mutationを実行しない。例外は、`SPEC-110` §33 `API-TKT-003`（同じ処理をする `HEAD` を含む）が行う次の2つの書込みだけとする（`UCR-110-035`）。

- Active QR TokenがないEntry Ticketへの初回のQR Token発行（`SPEC-080` `TQR-TOK-010`）
- 復元できないQR TokenのConsistency Review Caseの記録（`SPEC-150` `REL-REC-023`）

どちらも、owner-safe lookupとRate Limitの後に行い、再読込と並行要求では同じBusiness Causeの1件に収束し、Order・Ticket・Check-inのStateを変えない。他のOperationは、この例外を根拠に `GET` / `HEAD` で書き込まない。Karaoke QR（`SPEC-110` `API-KRK-SELF-003`）の初回発行の扱いは、そのOperationを実装する前に定める。

**SEC-API-022:** unsupported methodは`405 METHOD_NOT_ALLOWED`（`Allow` header付き）、unsupported content typeは`415 UNSUPPORTED_MEDIA_TYPE`、invalid JSON / syntaxは`400 MALFORMED_REQUEST`とし（`SPEC-110` §21）、これらをDomain state conflictへ誤分類しない。405 / 415 のHTTP statusだけを上書きして別の公開エラーコードを返さない。

**SEC-API-023:** `request_id` はcorrelationだけに使用し、Secret、Authorization credential、Domain Business Cause、Provider idempotency keyの代替にしない。

## 36. Forwarded header / client IP

**SEC-API-024:** `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `X-Forwarded-Host`, `X-Forwarded-Proto` は、実際のRailway ingress等の**immediate trusted proxyから付与されたことをruntime configurationで確認できる場合だけ**利用する。Pagesで静的JSを配信したことは、そのJSが送るAPI requestのtrusted proxy証明ではない。

**SEC-API-025:** trusted proxy chainを確立できない場合、rate limitのClient IPはdirect peer情報を使用し、arbitrary incoming forwarding headerを採用しない。

**SEC-API-026:** forwarded hostをabsolute URL、redirect、Email CTA、Stripe return URLのAuthorityにしない。

**SEC-API-030:** staging / productionでは、rate limitが使用するClient IPの導出方法を明示的なruntime configuration（信頼するproxy段数を表す0以上の整数。名称は `SPEC-180` が定義する）で与える。未設定、負数、非整数、parse不能はstartup security configuration failureとしてserviceをReadyにしない。`0` は「trusted proxyなし。direct peerを使用する」を明示する値であり、未設定とは区別する。Railway ingressが実際に付与するheaderと段数は外部事実であり、本書は捏造しない。`SPEC-180` が定める検証gateを通過するまで、段数を確定値として扱わない。

**SEC-API-031:** rate limitのClient IPは次の手順で導出する。参照するforwarded headerは `X-Forwarded-For` だけとし、`Forwarded`、`X-Real-IP` 等の他のheaderはClient IPの導出に使用しない。信頼するproxy段数が `N`（1以上）のとき、`X-Forwarded-For` をカンマで分割した要素の右から `N` 番目をClient IPとする。`N` が `0` の場合、headerが欠落している場合、要素数が `N` 未満の場合、または該当要素をIPアドレスとして解釈できない場合は、direct peerのアドレスを使用する（`SEC-API-025`）。direct peerのアドレスも得られずClient IPを導出できない場合は、IP単位のruleを評価できないため、`503 TEMPORARY_UNAVAILABLE` でFail Closedとする（`SEC-ABU-019`）。参照するheader名と段数はRailway ingressの外部事実であり、`SPEC-180` §17.2 #1 の確認結果によって変更しうる。

**SEC-API-032:** rate limitのcounter keyに使うClient IPは、`SEC-API-031` で導出した後、次のとおり正規化する。IPv4-mapped IPv6（`::ffff:a.b.c.d`）は対応するIPv4とする。それ以外のIPv6は上位64bit（/64）にmaskし、同じ/64に属する全addressを1つのIPとして扱う。IPv4はそのまま扱う。正規化した値を `SEC-ABU-015` のHMAC入力にする。理由は、IPv6では1つの利用者が通常 /64 以上を割り当てられ、addressを変えながらrequestするとaddress単位のper-IP ruleを回避でき、counter keyの数も無制限に増やせるためである。同じ/64を共有する別の利用者は、IPv4のNATと同じ共有IPとして扱う（`SEC-ABU-032`）。/64は本書の設計判断であり、外部事実ではない。

## 37. Enumeration resistance

**SEC-API-027:** Login、Password reset、Email verification開始等、Account存在を不要に開示するoperationは、成功 / 不存在でUser-visible文言とresponse timing差を過度に変えない。Providerがgeneric responseを返せる場合はそれを維持する。

**SEC-API-028:** Owner resource existenceは`SEC-AZ-008`の404 policyを使用する。

**SEC-API-029:** 本人向けbulk eligibilityは検証済み本人の条件のみを返し、業務DB／transport idempotency recordを作成・更新せず、共有cacheへ保存しない。POSTであることを理由にmutationとして扱わない。Orderの通知サマリーは `SPEC-120 EML-NTF-003` のDTOだけとし、宛先・本文・Provider状態を露出しない。サマリー部分障害の非阻害扱いはOwner認可やOrder本体の取得失敗へ拡張しない。Display nameは `SPEC-030` §9.2の正規化後のplain textとして保存・escapeし、任意Fieldのmass assignmentを拒否する。

---

# Part VIII — Database Security

## 38. Database access model

Business Schemaは `app` であり、Browser / React SPA / Neon Data APIから直接操作させない。Auth Directoryの限定参照は `SPEC-100 §5.1` のみ許可する。

本システムは**grant-based server-only access**をCanonicalとし、RLSをprimary authorization mechanismにしない。

**SEC-DB-001:** Hono runtimeは専用DB login principal `app_runtime` 相当を使用する。

**SEC-DB-002:** schema migrationは別principal `app_migrator` 相当を使用し、runtime credentialからDDL、GRANT、role creation、extension管理を行えないよう分離する。

## 39. Runtime DB principal privilege

`app_runtime` は次のleast privilegeを持つ。

- `CONNECT` to target production database
- `USAGE` on schema `app`
- explicit table / sequence privilege only
- `SELECT`, 必要tableへの `INSERT`, 必要tableへの `UPDATE`
- Business historyへのgeneric `DELETE`なし
- `CREATE` on database / schemaなし
- `ALTER`, `DROP`, `GRANT`, role managementなし
- superuser / `BYPASSRLS` / replication privilegeなし
- Neon managed `neon_auth`へのdirect writeなし。runtimeのdirect readも禁止し、API / Email Workerだけが `auth_read.identity_directory` の3項目を参照できる

**SEC-DB-003:** migration convenienceを理由に`app_runtime`へschema owner相当権限を与えない。

## 40. Neon Browser role closure

Production migrationは最低限次の意図を満たすGRANT / REVOKEを持つ。

```text
REVOKE ALL ON SCHEMA app FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA app FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA app FROM PUBLIC;

```

future tableにも漏れないようdefault privilegeを同様に設定する。実在するBrowser / Data API向けroleを列挙して同様に閉じ、`anon` / `authenticated`という旧Provider固有roleの存在を前提にしない。

**SEC-DB-004:** Neon Data APIを業務経路に採用せず、`app` / `auth_read`をBrowserへ公開しない。

**SEC-DB-005:** Browser / Data API向けroleに `app` / `auth_read` のUSAGE / object privilegeを与えず、設定事故でもFail Closedとなることを実roleで検証する。

RLSを追加のdefense-in-depthとして将来採用してよいが、Hono API authorization / grantsを置換してはならない。RLS導入がDomain query semanticsを変更する場合は `SPEC-100` 変更対象とする。

## 41. Search path hardening

**SEC-DB-006:** Runtime connectionの`search_path`にuntrusted writable `public` schemaを含めない。runtime SQLは `pg_catalog, app` 相当へ固定し、application-owned objectは可能な限りschema-qualifiedする。

**SEC-DB-007:** Raw SQLでunqualified function / operator / tableを使用する場合、search path hijackが成立しないことをmigration / testで確認する。

## 42. DB connection security

**SEC-DB-008:** Production Database connectionはTLSを必須とし、certificate verificationを無効化しない。

**SEC-DB-009:** `DATABASE_URL` / DB PasswordをBrowser、React SPA client bundle、log、error responseへ出さない。

**SEC-DB-010:** Production DB credentialをPreview / local / test environmentへ再利用しない。

## 43. Production data copy

**SEC-DB-011:** Production database dumpをnonproductionへ無制限copyしない。

本構成ではProduction Business Data / Auth Data / Session materialのnonproductionへのclone・branch・dumpを禁止する。synthetic dataで検証する。将来この禁止を変更する場合も、少なくとも次の匿名化・機密除去を必要条件とし、所有者の仕様変更承認なしに実行しない。

- Auth Subjectをnonproduction identityへ利用できない値へ置換
- Emailをsynthetic addressへ置換
- raw / encrypted QR token materialとlookup digestを除去または再生成不能化
- provider identifier / receipt URLを不要なら除去
- Session / Secretを含めない
- export fileは一時artifactとし、7日以内に削除

**SEC-DB-012:** Backup encryption / restore availabilityの運用詳細は `SPEC-150` / `SPEC-180` へ委譲するが、backupへproduction Secretを埋め込む設計は禁止する。

---

# Part IX — Secret / Key Management

## 44. Secret classification

| Secret / trust material | Class | Authorized reader |
|---|---|---|
| Auth Directory読取を含むDB credential | S1 Critical | API / Email Worker各自の専用DB role。認証tableの直接権限なし |
| Neon管理API / Google OAuth / Auth SMTP credential | S1 Critical | 環境専用のProvider設定・保護されたdeployment identityのみ。通常API / workerへ配布しない |
| Neon Auth JWKS / public validation key | T1 Trust Material | Hono JWT verifier。Secretではないがorigin固定 |
| Database connection credential | S1 Critical | Hono runtime / migration principal別々 |
| Stripe secret key | S1 Critical | Hono payment component only |
| Stripe webhook signing secret | S1 Critical | Hono Stripe webhook verifier only |
| ZeptoMail Send Mail token | S1 Critical | Email worker only。Client / log / responseへ出さず、他API用途に使用しない |
| ZeptoMail Webhook Authentication Key（current / previous） | S1 Critical | Hono ZeptoMail webhook verifier only |
| QR lookup HMAC key | S1 Critical | Hono QR component only |
| QR AEAD encryption key | S1 Critical | Hono QR display / rotation component only |
| Application signing/encryption key | S1 Critical | その用途のserver component only |
| Rate limit store connection credential | S1 Critical | Hono rate limit component only（API serviceのみ。Worker / Migrator / Purge / Backupへ配布しない） |
| Rate limit counter HMAC key | S1 Critical | Hono rate limit component only（API serviceのみ） |
| List cursor HMAC key | S1 Critical | Hono API list pagination component only（API serviceのみ。`SPEC-110` `API-QRY-005`、`SPEC-180` §28.3） |
| CSRF token / OAuth state | S2 Ephemeral | Provider protocolの必要な当事者のみ。認証中継で保護しlogへ出さない |

**SEC-KEY-001:** S1 Secretを`VITE_*`、Client-side environment、HTML、source map、analytics、error messageへ公開しない。Pagesの静的buildへserver Secretを渡さない。

**SEC-KEY-002:** S1 Secretをsource controlへcommitしない。`.env` sampleには値ではなくvariable nameだけを置く。

**SEC-KEY-003:** Secret readerを「serverだから全部読める」にしない。Stripe componentがQR keyを、Email workerがDB migration credentialを読む必要はない。

## 45. Environment separation

**SEC-KEY-004:** Production / staging / preview / developmentはSecretを共有しない。

最低限別にする。

- Neon project / server credential
- Database runtime credential
- Stripe secret / webhook secret
- ZeptoMail Send Mail token / Webhook Authentication Key
- QR HMAC / AEAD keys
- application signing keys
- Rate limit store credential / Rate limit counter HMAC key
- List cursor HMAC key

**SEC-KEY-005:** Production SecretをCI log、developer shell history、issue tracker、chat、test fixtureへコピーしない。

## 46. Rotation baseline

S1 Secretは次のruleでrotateする。

- routine rotation: **180日以内**
- suspected exposure / staff offboarding / repository leak等: **即時**
- environment clone時: clone先で必ず新規発行
- write operationは常にcurrent keyのみ
- previous key acceptanceは明示されたgraceだけ

**SEC-KEY-006:** missing current Secret、unknown key version、duplicate current key設定はstartup security configuration failureとしてserviceをReadyにしない。

### 46.1 Provider webhook secret overlap

Routine rotationではcurrent / previous webhook verification secretのdual verificationを最大 **24時間** 許可する。どちらで検証成功したかはinternal metadataとして区別する。

Stripe Webhookでは、current / previousは `SPEC-180` §30.2 の `STRIPE_WEBHOOK_SECRET` / `STRIPE_WEBHOOK_SECRET_PREVIOUS` とする。どちらで検証成功したか（internal metadata）は `SPEC-160` §30 の `signature_secret_slot`（log）に残し、Webhook Receiptの列と `canonical_snapshot` には残さない。24時間は `SPEC-180` §29 の手順で守り、APIは時刻で判定しない。

ZeptoMail Webhookでは、24時間を `SPEC-180` §29 の手順4（Agentの鍵の変更）から数える。手順2から手順4までは、Agentが署名に使う鍵はまだold（previousに置いた鍵）であり、previousは現に使われている鍵であるため、併用期間に数えない。手順2から手順4までは続けて行う。oldは手順4から24時間が経った後に削除する。手順4の後にoldで署名された配信は、`ts` が手順4より前であるため、手順4から24時間を過ぎると `SEC-EML-013` のtoleranceで必ず拒否される。そのため、oldで受け付ける範囲は手順4から24時間を超えない（G-d9）。

Compromise rotationではprevious secretを即時revokeし、overlapを許可しない。

**SEC-KEY-007:** old secretで検証できたことを理由にtimestamp / event dedupeをskipしない。

### 46.2 QR key overlap

QR key rotationはPart XIを使用する。Active Tokenが旧versionで存在する間、read/decrypt用旧keyを保持できるが、新規Token / rewrapはcurrent versionだけを使用する。

## 47. Secret storage / backup boundary

**SEC-KEY-008:** Cloudflare Pages / Railway / Neon等の最終Secret store wiringは `SPEC-180` が定義するが、Secretはdeployment-time server secret storeから注入し、Database business rowへ保存しない。

**SEC-KEY-009:** QR cryptographic keyをQR row、Notification context、Consistency Review detailへ保存しない。

**SEC-KEY-010:** Backup / disaster recoveryでSecret復元が必要な場合、Secret backupはBusiness Database backupと別のaccess boundaryに置く。具体的媒体 / escrowは `SPEC-180` が定義する。

---

# Part X — Stripe / Payment Security

## 48. Checkout / card data

**SEC-PAY-001:** Payment UIは `SPEC-070` のStripe Checkout hosted paymentを使用し、本システムがcard number / CVCを入力・保存・logするformを作らない。

**SEC-PAY-002:** Business Database、Browser storage、Notification、Admin viewへPAN / CVC / raw Payment Method secretを保存しない。

**SEC-PAY-003:** amount / currency / line itemはOrder SnapshotからServer-side生成し、Client入力をAuthorityにしない。

**SEC-PAY-004:** Stripe success URL / cancel URL / Browser ReturnはPayment Authorityではない。

## 49. Stripe Webhook

`POST /api/v1/webhooks/stripe` は `SPEC-110` を維持する。

**SEC-PAY-005:** webhook raw bodyを最大1 MiBで受理し、JSON reserialization前にconfigured signing secretでStripe official verifier相当のsignature verificationを実行する。

**SEC-PAY-006:** signature timestamp toleranceは **300秒** とする。tolerance外のcaptured requestをreplayとしてBusiness effectへ使用しない。

**SEC-PAY-007:** invalid / missing signatureは`400 WEBHOOK_SIGNATURE_INVALID`とし、正規Webhook Receiptを作成せず、Order / Refund / Ticket / Reservation / Inventoryを変更しない。

**SEC-PAY-008:** verified Event IDは`app.webhook_receipts.stripe_event_id UNIQUE`でdedupeする。duplicate EventからBusiness effectを再実行しない。

**SEC-PAY-009:** Event ID、Checkout Session ID、PaymentIntent IDをClient body / queryからProvider Authorityとして受けない。

**SEC-PAY-010:** metadata / client referenceはcorrelation cross-checkでありAuthorization credentialではない。

## 50. Webhook stale / replay / livemode

**SEC-PAY-011:** signatureがvalidでも、Payment Bindingが一意に解決不能、amount / currency mismatch、unexpected stateの場合はBusiness Confirmationを行わずReview boundaryへ送る。ただし、Payment Bindingへ解決できない `checkout.session.expired` は、Review boundaryへ送らず、Business Databaseの業務の行を変えずにReceiptを `IGNORED` とする（`SPEC-150` `REL-WHK-010`、`UCR-150-012`）。失効したSessionでは支払が成立せず（`SPEC-070` `PAY-CHK-007`）、Business Confirmationの対象がないためである。Payment Bindingへ解決できない `checkout.session.completed` はReview boundaryへ送る。Refund Recordに対応しない `refund.*` のEventも、Business Databaseの業務の行を変えずにReview boundaryへ送る（Receiptを `REVIEW_REQUIRED` とする。`SPEC-150` `REL-WHK-011`、`UCR-150-013`）。Eventの `livemode` が当該環境のStripe modeと一致しない場合と、トップレベルの `account` が欠落・nullのいずれでもない場合（`SPEC-070` §8）は、Review boundaryへ送らず、`SEC-PAY-012` のとおり拒否する。

**SEC-PAY-012:** 各環境で、verified Stripe Eventの `livemode` が当該環境のStripe mode（`SPEC-180` §8.1・§30。`production` は `true`、`staging`・`development`・`test` は `false`）と一致することを要求する。一致しないEventは、署名検証の成功の後にJSONとして読めないEvent、provider eventの形を満たさないEvent、トップレベルの `account` が欠落・nullのいずれでもないEventとともに、`SPEC-110` §32 手順5のとおり `400 WEBHOOK_SIGNATURE_INVALID` で拒否し、Webhook Receiptを作らず、Business Databaseを読み書きせず、Review boundaryへ送らない。Test-mode EventでProduction Orderを更新しない。

## 51. Refund security

**SEC-PAY-013:** Refundは `SPEC-070` のfull refund onlyを維持し、Client-specified arbitrary amountを受けない。

**SEC-PAY-014:** Refund requestはactive Administrator + `recovery.exception.execute` + explicit refund operation + current eligible state + required `Idempotency-Key`を全て要求する。

**SEC-PAY-015:** Stripe result unknown時に別idempotency keyで2件目のRefundを作らない。same Refund Record / same Stripe idempotency keyでreconcileする。

**SEC-PAY-016:** UI confirmationはRefund authorization、CSRF defense、idempotency、current state再評価の代替ではない。

## 52. Receipt URL

**SEC-PAY-017:** Stripe receipt URLを表示する場合、Server-sideで次を満たすURLだけをallowする。

- absolute `https` URL
- username / password componentなし
- configured `STRIPE_RECEIPT_ALLOWED_HOSTS` exact host allowlistに一致
- control characterなし

照合は次の順に行い、1つでも満たさなければ不一致とする（`UCR-180-008`）。

1. 保存された文字列を解析の前にそのまま検査し、制御文字（Unicode general category `Cc`）、空白、`\` を含まない。URL parserが黙って取り除く・直す文字を、解析後の値で見逃さないためである。
2. base URLなしでURLとして解析できる（相対URLは不一致）。
3. schemeが `https:` である。
4. username・passwordが空である。
5. portが空である。URL parserはschemeの既定port（`https:` の `443`）の明示を空へ正規化するため、`:443` の明示は許可し、それ以外の明示portは不一致とする。
6. 解析後のhost（URL parserが正規化した値）が、`SPEC-180` §30.1 の `STRIPE_RECEIPT_ALLOWED_HOSTS` の要素のいずれかと完全に一致する。suffix一致・subdomainの許可を行わない。

許可集合が空なら、すべて不一致とする。設定の形、未設定・不正な値の扱いは `SPEC-180` `INF-PRV-004` に従う。

allowlist不一致時はlinkを非表示とし、provider responseをHTMLとしてproxy / renderしない。

**SEC-PAY-018:** Receipt URLをServer-side fetchしてCustomerへproxyする機能を追加しない。これによりSSRF / content injection boundaryを増やさない。

---

# Part XI — Ticket / QR Security

## 53. QR bearer model

`SPEC-080` のCanonical payloadを維持する。

```text
r39x1.ent.<43-char-base64url-random>
r39x1.krk.<43-char-base64url-random>
```

random componentは256-bit CSPRNGである。

**SEC-QR-001:** raw QR tokenはcredential-like bearer valueとして扱い、Email、URL、analytics、log、Admin view、error detailへ出さない。

**SEC-QR-002:** QR tokenを知っていることはCustomer ownership証明ではない。Customer QR displayはOwner authorization、Staff scanはStaff authorizationを別途要求する。

## 54. Lookup digest

`app.qr_tokens.lookup_digest` は次で計算する。

```text
HMAC-SHA-256(
  key = QR_LOOKUP_KEY[key_version],
  message = UTF8(canonical_full_qr_payload)
)
```

結果32 byteをDBへ保存する。

**SEC-QR-003:** unkeyed SHA-256だけでraw token lookupを構成しない。

**SEC-QR-004:** QR scan時はformat / purpose / exact lengthを先に検証した後、accept-read key versionごとにdigestを計算し、DB lookupする。

## 55. Protected token material

`app.qr_tokens.protected_token_material` は**AES-256-GCM**でapplication-side暗号化する。

Canonical plaintext:

```text
32-byte raw random token material
```

Canonical AEAD parameters:

- key: 256 bit `QR_AEAD_KEY[key_version]`
- nonce: CSPRNG 96 bit、暗号化ごとに新規
- authentication tag: 128 bit
- envelope version: `1`
- AAD:
  ```text
  r39x1|<ENTRY|KARAOKE>|<ticket_internal_id>|<protection_key_version>
  ```

AADの表記（`UCR-140-004`）:

- AADは上記の文字列をUTF-8でencodeしたbyte列である。各要素の間の区切りは `|`（U+007C）1文字とし、前後の空白、改行、終端文字を含めない。
- 先頭は固定の文字列 `r39x1` である。
- purpose要素は `app.qr_tokens.purpose` の値を大文字のまま `ENTRY` または `KARAOKE` と書く。
- `<ticket_internal_id>` は対象Ticketの内部bigint IDである。purposeが `ENTRY` ならEntry Ticketの `app.entry_tickets.id`（= `app.qr_tokens.entry_ticket_id`）、`KARAOKE` ならKaraoke Ticketの `app.karaoke_tickets.id`（= `app.qr_tokens.karaoke_ticket_id`）とする。
- `<protection_key_version>` は暗号化に使った `QR_AEAD_KEY` のversionであり、`app.qr_tokens.protection_key_version` と同じ整数である。
- 数値の要素（`<ticket_internal_id>` と `<protection_key_version>`）は、1以上の整数の10進表記とする。使う文字はASCII数字（U+0030〜U+0039）だけとし、要素の全体が正規表現 `[1-9][0-9]*` に一致する。符号、先頭の0、桁区切り、小数点、全角数字等のASCII以外の数字を含めない。locale依存の書式化を使わない。

例（値は説明用の合成値）: Entry Ticketの内部IDが `42`、key versionが `1` のとき、AADは `r39x1|ENTRY|42|1` のUTF-8 byte列である。

Binary envelope:

```text
1 byte envelope_version
12 bytes nonce
32 bytes ciphertext
16 bytes authentication_tag
```

**SEC-QR-005:** AES-GCM nonceを同じkeyで再利用してはならない。

**SEC-QR-006:** AEAD authentication failure時にplaintextを返さず、QR display / rotationをFail Closedにする。

**SEC-QR-007:** `protected_token_material`だけを別Ticket rowへcopyしてもAAD verificationで復号成功しない設計とする。

## 56. Key versioning

`protection_key_version` はHMAC / AEADの**key bundle version**を表す。

1 versionは別々の256-bit secretを持つ。

```text
QR_LOOKUP_KEY[vN]
QR_AEAD_KEY[vN]
```

同じraw keyをHMACとAES-GCMへ再利用しない。

**SEC-QR-008:** new Tokenはcurrent write versionだけを使用する。

**SEC-QR-009:** read pathはcurrent + migration中のprevious versionを明示allowlistし、未知versionを「current keyで試す」fallbackをしない。

## 57. QR key rotation

Routine rotation sequenceは次とする。

1. new version key bundleをserver Secret storeへ配置
2. application read allowlistへold + newを配置
3. write current versionをnewへ切替
4. active QR rowをbatchでlock
5. old AEADでraw 32 byteを復号
6. same canonical raw tokenをnew HMACでre-digest
7. new AEAD nonceでre-encrypt
8. `lookup_digest`, `protected_token_material`, `protection_key_version`を同一transactionで更新
9. active old-version rowが0件になったことを確認
10. grace終了後old keyをremove

このmigrationはraw QR payload自体を変えないためCustomer screenshotを無用に失効させない。

**SEC-QR-010:** rotation migrationで復号不能rowを新Tokenへ勝手に置換しない。affected TicketをConsistency Review対象にし、Owner-visible QR displayをFail Closedとする。

**SEC-QR-011:** compromiseがraw Token自体に及ぶ場合はglobal rewrapではなく `SPEC-080` のTicket-specific QR rotationを使用し、旧Tokenを`REVOKED`にする。

## 58. QR display

**SEC-QR-012:** Customer QR displayはverified Session + owner-safe Ticket / Reservation lookup + current `VALID` stateを要求する。

**SEC-QR-013:** QR responseは`Cache-Control: no-store, private`とし、raw payloadをURL path / queryに置かない。

**SEC-QR-014:** Administrator QR rotation responseへ新raw tokenを返さない。Owner自身のQR endpointから取得させる。

## 59. Scanner input

**SEC-QR-015:** Staff camera / scanner inputはtransient memoryだけで扱い、localStorage、IndexedDB、URL、analytics、crash reportへ保存しない。

**SEC-QR-016:** scan result routeへraw tokenをquery / fragment / history stateとして残さない。

**SEC-QR-017:** camera libraryへ第三者cloud OCR / image uploadを行わせない。QR decodeはBrowser local処理とし、Hono APIへ送るのはcanonical text payloadだけとする。

## 60. Check-in security

**SEC-QR-018:** Check-inはactive `STAFF` + correct Capability + purpose binding + current Ticket state +必要なReservation conditionをServer-sideで検証する。

**SEC-QR-019:** Check-in成功は `SPEC-080` / `SPEC-100` のatomic Ticket `VALID -> USED` + immutable Check-in insertにより最大1回とする。

**SEC-QR-020:** QR screenshot / copied tokenが存在し得ることを前提とし、秘密保持だけに依存しない。single-useとcurrent stateを最終防御とする。

---

# Part XII — ZeptoMail / Email Security

## 61. Recipient authority

**SEC-EML-001:** Business Email recipient authorityは `recipient_profile_id -> Business Profile.auth_subject -> Neon Auth server-side lookup` とする。

**SEC-EML-002:** Client-supplied Email、Stripe Checkout Email、query parameter、Admin free-text Emailをrecipient authorityにしない。

**SEC-EML-003:** 初回Provider call前に`SPEC-120`のrecipient snapshotを固定し、自動retryで暗黙変更しない。

**SEC-EML-004:** `CURRENT_VERIFIED` recipient refreshはAdministrator recovery operationでのみ実行し、current Neon Auth verified Emailを再解決してsnapshot revisionを更新する。`UNKNOWN_RESULT`中は変更しない。

## 62. ZeptoMail API / header security

**SEC-EML-005:** `ZEPTOMAIL_SEND_MAIL_TOKEN`, `EMAIL_FROM`, `EMAIL_REPLY_TO`はserver configurationからのみ取得し、Client inputを使用しない。`ZEPTOMAIL_SEND_MAIL_TOKEN`のauthorized readerはEmail workerだけである。ZeptoMailのProvider Result Lookup（Email Logs API）は使わないため、そのcredentialを定義しない（`SPEC-120` §28.3、G-d10。利用者の決定、2026-12-21）。これらをClient bundle / log / responseへ返さず、新しいworkerやAPI-to-worker同期経路を追加しない。open / click trackingを有効にしない（`SPEC-120` `EML-RSD-004`）。

**SEC-EML-006:** recipient address、From、Reply-To、subjectにCR / LFを含む入力をrejectし、header injectionを防止する。

**SEC-EML-007:** Template contextはnotification typeごとのZod schemaで検証し、HTML renderではReact escapingを維持する。

**SEC-EML-008:** arbitrary HTML stringをTemplate contextとして受け取り`dangerouslySetInnerHTML`へ渡さない。

## 63. Email links

**SEC-EML-009:** CTA originはtrusted `APP_BASE_URL`から生成し、Host header / Client inputから生成しない。

**SEC-EML-010:** Email URLへraw QR token、Neon access / refresh token、Password reset token、Email verification token、Stripe Secret、Internal bigint IDを埋め込まない。

**SEC-EML-011:** CTA pathは `SPEC-120` のallowlisted existing Mypage routeだけを使用し、arbitrary redirect URLをTemplate contextへ持たせない。

## 64. ZeptoMail Webhook

`POST /api/v1/webhooks/zeptomail` は `SPEC-120` を維持する。

**SEC-EML-012:** max 256 KiB raw body（受信した未加工のbyte列）をparse / reserialization前に、`SPEC-120` §28 の手順でHMAC-SHA256（keyはAgentのAuthentication Key）により検証する。比較は定数時間で行う。current keyで一致しない場合だけprevious key（設定されている場合）で検証する。previous keyの併用は、Agentの鍵を変えてから（`SPEC-180` §29 の手順4）24時間とし（§46.1）、key漏えい時は併用せずold keyを即時revokeする。

Required signed header:

```text
producer-signature
```

**SEC-EML-013:** webhook timestamp（`producer-signature` の `ts`）のtoleranceは、server時刻より過去へ **24時間**、未来へ **300秒** とし、tolerance外のcaptured requestをreplayとしてrejectする。ZeptoMailは受信側の `404`・`503` の応答に対して、最初の配信と同じraw body・同じ `producer-signature`（`ts` は最初の配信の時刻のまま）で再配信した（S-5では最初の配信から +10分・+30分・+70分の3回。他の応答での挙動とそれより後の再配信は確かめていない。`SPEC-120` `OPEN-MAIL-4`）。過去側を300秒にすると正しい再配信を拒否し、受信側の一時的な失敗のeventを取り込めなくなるため、過去側だけを24時間とする（G-d9。利用者の決定、2026-12-21、`UCR-120-001`）。24時間は、previous keyの併用期間（`SEC-EML-012`）と、Email Unknown Resultの22時間の照合期限（`SPEC-150`）を覆う値である。Stripe（`SEC-PAY-006`）の300秒は変えない。ZeptoMailの署名は `ts` をMACの入力に含まない（公開資料のsampleと、S-0のテスト配信で確認。`SPEC-120` §28、`OPEN-MAIL-5`）ため、timestampの検査だけでreplayを防げるとみなさず、`SEC-EML-014` のdedupeを必須とする。tolerance内のreplay（同じ `webhook_request_id`）は、`SEC-EML-014` のreceiptで重複として扱い、Notification / Attemptを再び変えない。そのため、receiptはtolerance（24時間）より早く削除しない。

**SEC-EML-014:** verified `webhook_request_id`（`provider_event_key`）と `event_message` の中の位置（`event_index`）の組をUNIQUEとしてdedupeし、duplicate delivery eventを重複処理しない。同じ `webhook_request_id` のreceiptが既にあるrequestは、全体をduplicateとして扱う（`SPEC-120` §28.1、§41）。

**SEC-EML-019:** 署名検証済みpayloadの `mailagent_key` が業務通知用Agent（`EXPECTED_ZEPTOMAIL_MAILAGENT_KEY`）と一致しないeventを、Notification / Attemptへ適用しない（`SPEC-120` `EML-WHK-002`）。別Environment・別用途のAgentのeventを取り込まないためである。そのreceiptは `event_type='AGENT_MISMATCH'` とし、照合に使う値（`email_delivery_attempt_id`・`provider_message_id`・`provider_correlation_key`）を残さず、Administratorの照合（`SPEC-110` `API-ADM-REC-006`）でも根拠にしない。

Rate Limitのclass ID `resend_webhook`（§68）は歴史的な識別子であり、Provider名の意味を持たない。ZeptoMail Webhookに適用する（`UCR-120-001`。class IDと値は変えない）。

**SEC-EML-015:** invalid signatureはNotification / Attempt / source Business stateを変更しない。

## 65. Provider result unknown

**SEC-EML-016:** `UNKNOWN_RESULT` は成功でも失敗でもない。同じProvider Correlation Keyでも新しいkeyでもblind resendしない（`SPEC-120` `EML-IDM-002`）。

**SEC-EML-017:** Unknown Result recoveryは `SPEC-120` の「Send Mail APIを再度呼ばず照合だけで確定する」規則と22時間の照合期限（§25.1）を変更しない。

**SEC-EML-018:** Notification retry / cancelからOrder、Ticket、Reservation、Goods、Refundの元Business Transactionを再実行しない。

## 66. Email PII persistence

**SEC-EML-019:** Email body全文、plain-text全文、provider response body全文を通常DB / log / Admin responseへ保存しない。

**SEC-EML-020:** `recipient_email_snapshot` は送信に必要なPIIとしてBusiness Database内に保持してよいが、Admin list/detailではPart XVのmaskingを適用し、Staffへ返さない。

---

# Part XIII — Rate Limit / Abuse Protection

## 67. Enforcement model

Rate limitはDomain authorizationの代替ではない。Rate limitを通過してもAuthentication / Authorization / Business Ruleを必ず評価する。

**SEC-ABU-001:** Production rate limitはmulti-instanceで共有されるenforcement layerを使用する。per-process in-memory counterだけをProductionの唯一controlにしない。

具体的なCloudflare Pages / Railway / edge / shared store wiringは `SPEC-180` が選定する。共有storeの製品・配置・Secret・readinessは `SPEC-180` が定義し、本書は共有storeが満たすべきcontrol semanticsを定義する。

**SEC-ABU-002:** Rate limit configurationがmissing、0、negative、parse不能の場合は「unlimited」へfallbackせずstartup / readinessをfailureにする。

### 67.1 Config model

各classは次の設定を持つ。

```text
burst_limit
burst_window_seconds = 10
sustained_limit
sustained_window_seconds = 60
```

Productionでは下表の値を**上限**とする。より厳しくすることは可能だが、上限を増やす場合はSPEC-140変更を必要とする。

**SEC-ABU-010:** §68の各Class ID（「Class ID」列）のburst / sustained上限と追加ruleの上限は、実装内のcanonical ceilingとして保持する。runtime configurationは各classの `burst_limit` / `sustained_limit` と追加rule値を与える。staging / productionでは全値が正の整数かつ対応するcanonical ceiling以下でなければならず、欠落・0・負数・非整数・parse不能・ceiling超過は `SEC-ABU-002` に従いserviceをReadyにしない。追加ruleの `window_seconds` は§68に記載されたwindowに**固定**され、runtime configurationで変更できない。変更できるのは `limit` だけで、canonical ceiling以下に限る。windowを短縮すると、同じ `limit` でもwindowあたりの許可数が増えてcanonical上限を実質的に緩和し、延長するとcanonicalの意図と異なる制限になるため、canonical値と一致しない `window_seconds` は欠落・ceiling超過と同じく `SEC-ABU-002` に従いReadyにしない。configuration欠落時にceiling値へ暗黙fallbackしない。development / testはceiling以下のより小さい値を設定してよい。変数名と形式は `SPEC-180` が定義する。

### 67.2 Shared enforcement semantics

**SEC-ABU-011:** 全API replicaは同一環境内で共有される1つのstoreのcounterを参照する。環境間でstore / counterを共有しない。

**SEC-ABU-012:** 各ruleは**sliding window log**として評価する。すなわち、任意の `window_seconds` 区間において、admitされたrequest数がlimitを超えてはならない。固定窓counter（窓境界で最大2倍のrequestを通す方式）および近似sliding windowは、§68の上限を満たさないため使用しない。

**SEC-ABU-013:** rate limitの**1回の評価**に含まれる全ruleは、storeに対する**単一のatomic操作**で評価する。その評価で1つでも超過したruleがあれば、**その評価のいずれのcounterにも記録せず**拒否する。全ruleに余裕がある場合だけ、その評価の全ruleへ同時に記録してadmitする。1回の評価の内部でruleごとに別々にread / writeしてはならない。

評価は§67.3の位置ごとに独立して行う。1 requestでは、段階1、段階2、段階3（`SEC-ABU-017`）の順に、それぞれ別の評価として最大3回行う。評価と評価の間にはtoken検証、Webhook署名検証、認可確認等のstore外の処理が入るため、複数の評価を1つのatomic操作にまとめることはできない。したがって、前の評価でadmitされて記録済みのcounterは、後の評価での拒否によって取り消さない。**後の評価で拒否されたrequestは、前の評価に含まれるruleのcounterを消費する**（そのrequestがそれらのruleの対象に到達した事実として残る）。一方、拒否された評価自身は、その評価のcounterを消費しない。§68.1のAuthentication-failure guardは、token検証に失敗したrequestだけが評価する通常の1回の評価であり、他のruleと同じくatomicである（`SEC-ABU-021`）。`auth_form_proxy` のidentifier ruleは、bodyの読取り後に別の評価（段階1b）として行う（`SEC-ABU-024`）。

**SEC-ABU-014:** 時刻はstore側の単一の時計から取得する。API process-localの時計をwindow判定に使用しない。

**SEC-ABU-015:** counter keyに使うIP、Auth Subject、正規化済みlogin identifier、resource reference、QR lookup digestは、環境専用のSecret keyによる**HMAC-SHA256**でhash化した値だけを使用する。無keyのhash（plain SHA-256等）は使用しない。keyにraw IP、Email、Auth Subject、QR、tokenを含めない。logとmetric labelにもcounter keyを出さない。UUID形式のresource reference（`offering_ref`、`goods_ref`、`slot_ref`、`order_ref`、`ticket_ref`、`reservation_ref`、`goods_item_ref`、`target_profile_ref` 等。`SPEC-110` `API-RLC-007` の表の参照）は、入力の検証後に**lowercase canonical形式（8-4-4-4-12）へ正規化してから**、重複判定とHMAC導出を行う。requestのUUIDは大文字・小文字の表記を受け付けるため、正規化しないと、DBでは同一のresourceが異なるcounter keyになり、共有上限が分裂する。

**SEC-ABU-016:** HMAC keyのversionをcounter keyに含める。routine rotationは `SEC-KEY-006` / §46の180日以内とし、rotation直後に既存counterが無効（実質reset）になることを許容する。dual-key同時評価は行わない。rotationはEvent当日等のpeak運用を避けて実施する。全counter keyには、そのruleの最長windowに等しい以上のTTLを設定し、TTLのないkeyを作らない。

### 67.3 Evaluation order

**SEC-ABU-017:** rate limitは3つの段階で評価する（`auth_form_proxy` だけは、段階1の後にbody読取りを挟む段階1bを持つ）。Authentication-failure guard（§68.1）は、この段階の外で、token検証に失敗した場合だけ評価する（`SEC-ABU-021`）。段階1と段階2は、DB accessおよびRole / Capability評価の**前**に行う。段階3は、対象の**認可確認が成功した後**、Domain preconditionとmutationの前に行う（`SEC-ABU-029`）。

| 段階 | 位置 | 評価するkey |
|---|---|---|
| 1 | routeのclassが確定した直後、認証（token検証またはWebhook署名検証）の前。`auth_form_proxy` ではbody読取りの前 | per-IP、webhook source IP、`public_read` のglobal。Webhookのglobal rule（`SEC-ABU-030`）、`auth_form_proxy` のidentifier rule（`SEC-ABU-024`）は含まない。guard対象class（§68.1）は、そのIPの同時検証slotを取得したうえで、guard counterを読み取るだけで、記録も拒否もしない（`SEC-ABU-021`、`SEC-ABU-033`）。この読取りは判定として数えない（`SPEC-160` §24.1） |
| 1b | `auth_form_proxy` のみ。段階1がadmitし、bodyを読み取った後、Providerへの中継の前 | (source IP, 正規化済みlogin identifier) の組のhash（`SEC-ABU-024`） |
| 2 | 認証の成功後、DB accessの前 | token検証成功後: per-auth-subject、per-staff-subject、per-admin-subject。Webhook署名検証成功後: webhook classのglobal rule（`SEC-ABU-030`） |
| 3 | 対象の認可確認の成功後（owner relationを持つself operationのowner-safeな対象の取得、購入開始operationの `purchase.start` の確認、Staff / Admin operationのRole + Capability）、Domain preconditionの前 | resource、QR digest、target resource / target profile（`SEC-ABU-029`）。そのkeyを導出するために必要な入力を構文検証した後に評価する |

段階1で拒否されたrequestは、認証へ進まない。段階1で拒否された `auth_form_proxy` のrequestはbodyを読まない（`SEC-ABU-031`）。段階1bで拒否された `auth_form_proxy` のrequestは、Providerへ中継しない。段階2で拒否されたrequestは、DB accessへ進まない。段階3は認可確認の後に評価するため、認可されない主体のrequestは段階3のcounterに到達しない。段階3のresource keyは、Public Reference等の存在確認なしに評価する（`§37` のenumeration resistanceを維持する。段階3に到達するのは、そのresourceへ認可された主体だけである）。ただし、購入開始operation（owner relationを持たず、認可確認は `purchase.start` の確認）は、`purchase.start` の確認の後、購入可否の事前確認を挟んで評価する（`SEC-ABU-029`）。owner relationを持つself operationは、owner-safeな対象の取得（存在確認を兼ねる）の後に評価する。operationごとの参照は `SPEC-110` `API-RLC-006` / `API-RLC-007` が定める。

**SEC-ABU-018:** 次はrate limitの対象外とし、storeへ問い合わせない。`/internal/health/live`、`/internal/health/ready`、およびCORS preflight（`OPTIONS`。Business actionを実行しない）。どのrouteにも一致しないpathと、既知pathに対する未対応methodは `405 / 404` の判定前に、`public_read` classのper-IPのburst / sustained ruleだけで評価する（global ruleは適用しない）。

health endpointをrate limitの対象外にする条件として、これらがrate limitを迂回してDB / Redisへ負荷をかける経路にならないよう、次を満たす。(1) `/internal/health/live` はprocess内の状態だけを返す。(2) `/internal/health/ready` は、API process内のreadiness snapshotを返すだけで、requestの処理の中でDB・Redis・外部serviceを呼ばない。snapshotは、requestとは独立した背景のprobeが最大30秒間隔で、同時に1件だけ更新する（`SPEC-180` `INF-HLT-004` / `INF-HLT-005`）。外部から連打されても、増えるのはprocess内のsnapshot読取りだけで、DB / Redisへの検査は増えない。(3) responseはgenericで、Secret・schema・provider status・内部状態を含まない（`SPEC-180` §38）。この条件を満たせないendpointは対象外にせず、`public_read` のper-IP ruleで評価する。

### 67.4 Store failure

**SEC-ABU-019:** rate limit storeに到達できない、応答がtimeoutする、実行エラーになる、メモリ上限で書き込めない、またはscriptを実行できない場合は、requestを `503 TEMPORARY_UNAVAILABLE`（`SPEC-110` §21）で拒否する。「許可して続行」「rule skip」「unlimited」「process-local counterだけで継続」へ切り替えない。結果が不明（timeout後にstoreでは実行済みの可能性がある）な呼び出しは失敗として扱い、同じrequestで再実行して二重記録しない。timeout値と短絡（circuit open）の扱いは `SPEC-150` に従う。store failureで `AUTHORIZATION_DENIED` やresource existence responseを返さない。process-local counterによる縮退運用は本書の契約に含めない。

## 68. Canonical Rate Limit Matrix

| Class | Class ID | Keys | Burst / 10s | Sustained / 60s | Additional resource/global rule |
|---|---|---|---:|---:|---|
| Public read | `public_read` | per-IP | 20 | 120 | global 10,000/min |
| Auth form/proxy | `auth_form_proxy` | per-IP | 10 | 40 | per (IP, normalized identifier) pair 5/10min |
| Auth session | `auth_session` | per-IP | 100 | 600 | なし |
| Auth callback | `auth_callback` | per-IP | 30 | 120 | なし |
| Self read | `self_read` | per-auth-subject + per-IP | 30 | 120 | IP 240/min |
| Purchase / checkout | `purchase_checkout` | per-auth-subject | 3 | 12 | per offering/resource 60/min（複数Itemのrequestは全distinct resource。`SEC-ABU-029`） |
| QR display | `qr_display` | per-auth-subject | 6 | 30 | per Ticket 12/min |
| Profile mutation | `profile_mutation` | per-auth-subject | 3 | 10 | なし |
| Staff Check-in | `staff_checkin` | per-staff-subject + per-IP | 40 | 180 | per QR digest 30/min; IP 300/min |
| Goods Handoff | `goods_handoff` | per-staff-subject | 10 | 60 | per Goods Item 10/min |
| Admin mutation | `admin_mutation` | per-admin-subject | 10 | 30 | per target resource 15/min |
| Role Assignment | `role_assignment` | per-admin-subject | 3 | 10 | per target profile 5/10min |
| Refund / QR rotation / Notification recovery | `high_risk_recovery` | per-admin-subject | 2 | 6 | per target resource 2/min and 10/hour |
| Stripe webhook | `stripe_webhook` | per trusted-derived source IP | 100 | 300 | global 3,000/min |
| ZeptoMail webhook | `resend_webhook` | per trusted-derived source IP | 100 | 300 | global 3,000/min |
| Authentication-failure guard（来場者向け） | `auth_failure_guard_attendee` | per-IP、token検証失敗のみ | 20 | 50 | なし（§68.1） |
| Authentication-failure guard（運営向け） | `auth_failure_guard_operator` | per-IP、token検証失敗のみ | 20 | 50 | なし（§68.1） |

Self readのclassは、本人のread operationに加え、Administrator / Staffが行うread operation（`SPEC-110` のAdministrator read catalog等）にも適用する。各operationが属するclassは `SPEC-110` の「Rate limit class assignment」が定義する。

Class IDは `SPEC-110` のassignment、runtime configuration、metric label、testで同一の綴りを使う。

**SEC-ABU-026:** §68の各classで、burst / sustainedは「Keys」列の**先頭のkey**にだけ適用する。「Keys」列に `+ per-IP` を持つclass（`self_read`、`staff_checkin`）では、2つ目のIP keyにburst / sustainedを適用せず、「Additional」列の `IP N/min` だけを適用する。評価されるruleは次のとおりである。

| class | 段階1（token検証前） | 段階2（token検証後） | 段階3（認可確認後） |
|---|---|---|---|
| `self_read` | IP 240/60秒 | auth subjectのburst 30/10秒、sustained 120/60秒 | なし |
| `staff_checkin` | IP 300/60秒 | staff subjectのburst 40/10秒、sustained 180/60秒 | QR digest 30/60秒 |

共有IPの来場者・Staffは、IP単位のburstではなく、IP単位の上限（`self_read` は240/分、`staff_checkin` は300/分）で制限される。Additional列のwindowは、`/min` が60秒、`/10min` が600秒、`/hour` が3600秒であり、いずれも固定である（`SEC-ABU-010`）。Keysがper-IPだけのclassでは、IP keyにburst / sustainedを適用する。

**SEC-ABU-027:** `/auth/*` 中継のうち、セッションの参照と終了（`GET /auth/get-session`、`GET /auth/token`、`POST /auth/sign-out`）は `auth_session` class、メールのリンクから開かれる認証完了のGET（`SEC-ABU-028`）は `auth_callback` class、それ以外の許可されたrouteは `auth_form_proxy` classとする（`SPEC-110` §56.1）。分離する理由は、会場Wi-Fi・キャリアNAT等で多数の正規利用者が同一IPを共有しても、通常のセッション参照が、認証試行向けの低いIP上限（`auth_form_proxy`）を消費しないためである。`auth_session`、`auth_callback`、`auth_form_proxy` のcounterは互いに独立し、一つの消費は他に影響しない。`auth_session` のIP上限は認証基盤への中継負荷を抑える粗い上限であり、認証試行の抑止は `auth_form_proxy` が担う。`auth_session` はtoken検証前のIP keyだけで評価され（段階1）、identifier ruleとAuthentication-failure guardを持たない。どのrouteにも一致しない `/auth/*` のpathは、`SEC-ABU-018` に従い `public_read` で評価する。

**SEC-ABU-028:** `/auth/*` 中継のうち、メールのリンクから開かれる認証完了のGET（`GET /auth/verify-email`、`GET /auth/magic-link/verify`）は `auth_callback` classとする（`SPEC-110` §56.1）。これらはログインフォームの送信ではなく、利用者がメール内の確認リンクを開く操作であり、会場Wi-Fi・キャリアNAT等で同一IPの多数の利用者が、ログイン試行・メール確認・Magic Link完了を続けても、認証試行向けの低いIP上限（`auth_form_proxy`、10回/10秒）に阻まれて認証を完了できなくなることを避ける。`auth_callback` のcounterは `auth_form_proxy` と `auth_session` のcounterと独立し、互いに消費しない。`auth_callback` はtoken検証前のIP keyだけで評価され（段階1）、identifier ruleとAuthentication-failure guardを持たない。リンクのtokenは、Providerが発行する推測困難な値であることを前提とする（Providerの仕様は外部事実であり、本書は断定しない）。総当たりの抑止は、Providerのtoken検証とProvider側のrate / bot protection（`SEC-ABU-005`）が担う。本classのIP上限は中継負荷を抑える粗い上限である。メールに含まれるOTPを送信してVerifyするPOST（`POST /auth/email-otp/verify-email`）は、利用者が入力する短いコードの総当たりが想定されるため `auth_callback` に含めず、`auth_form_proxy` に残す。

**SEC-ABU-029:** 複数の主体が共有する**resource単位のcounter**（§68の「Additional」列の `per offering/resource`、`per Ticket`、`per QR digest`、`per Goods Item`、`per target resource`、`per target profile`）は、対象に対する**認可確認が成功した後**にだけ評価・記録する（段階3）。認可確認とは、owner relationを持つself operationではowner relation（`SPEC-110` §24の手順6。owner-safeな対象の取得）、購入開始operationでは `purchase.start` の確認（`SPEC-060`。owner relationを持たない。下記「購入開始の事前確認」）、Staff / Admin operationではRole Assignment + Capability（手順7）である。段階3は手順8（Domain precondition）とmutationの前に行う。理由は、未認可の主体（有効なJWTを持つ一般利用者、他人のTicketを指定した利用者など）がBodyやpathで他者のresourceを指定し、正規の管理者・Staff・所有者のresource枠を消費して `429` にすることを防ぐためである。たとえば、一般の有効JWT所持者が `API-ADM-ROL-002` の `target_profile_ref` に対象profileを指定しても、Role / Capabilityの確認で `403` となり、`role_assignment` の対象profile枠（5回/10分）と `high_risk_recovery` のtarget枠は消費されない。認可確認（手順6 / 7）が `403` / `404` で終わったrequestは、段階3のcounterを変化させない。一方、認可確認を通過した後に手順8以降（Domain precondition）で `404` / `409` 等になったrequestは、段階3のcounterを消費したままになる（`SEC-ABU-013`）。たとえば `goods_handoff.execute` を持つStaffが未知の `goods_item_ref` を指定した場合、段階3を記録した後でresource照会が `404` になりうる。認可確認のためのDB accessは、段階1・段階2のIP / subject ruleの範囲に収まる（認証済みであっても、subjectごとのburst / sustained上限を超えて認可確認に到達できない）。QR digestは、Staff Capabilityの確認後に導出して評価し、QRの照会（手順8以降）の前に行う。段階3の評価位置は、認可確認の種類で決まる。(1) **Role + Capabilityが認可確認のStaff / Admin operation**（`staff_checkin`、`goods_handoff`、`admin_mutation`、`role_assignment`、`high_risk_recovery`）は、resourceの存在確認（業務DBの照会）の前に評価する。同じcounter履歴のkeyであれば、存在するresourceと存在しないresourceで評価結果は同一である（異なる履歴のkeyは比較できない）。唯一の例外は `API-ADM-ROL-003` で、`role_assignment` のruleが対象profile単位であり、pathの `role_assignment_ref` から対象profileを得るには業務DBの読取りが必要なため、Role + Capabilityの確認の後に、読取り専用の照会（DB writeもlockもなし）で対象profileを解決し、解決できた場合だけ段階3を評価する（**設計判断**。profileでなくassignmentをkeyにすると、同じprofileへの `API-ADM-ROL-002` と `API-ADM-ROL-003` が別のcounterになり、§68の「per target profile」を満たさない。この照会は `role_assignment.manage` を持つAdministratorに限られ、段階2のsubject rule（3回/10秒、10回/分）の範囲に収まる。assignmentが存在しなければ `404` で、段階3は記録しない）。(2) **owner relationを持つself operation**（`qr_display` の `API-TKT-003` / `API-KRK-SELF-003`、`purchase_checkout` の `API-CHK-001` / `API-ORD-002`）は、owner-safeな対象の取得（手順6）が存在確認を兼ねる。段階3は、この取得に成功した後に評価する。存在しない対象と他人の対象は、取得の時点で同じ `404` となり、段階3のcounterに到達しない。(3) **購入開始operation**（`API-PUR-CART-001`、`API-PUR-ENTRY-001`、`API-PUR-GDS-001`、`API-PUR-KRK-001`）は、下記の購入可否の事前確認の後に評価する。operationごとのresource参照（参照を持たないoperationの扱いを含む）は `SPEC-110` `API-RLC-006` / `API-RLC-007` が定める。

**複数のresourceを持つoperation:** `API-PUR-CART-001` は最大50件のItemを含む。段階3は、bodyの検証（件数、重複、Karaoke混入、型。これらの違反は `400` で、段階3へ到達しない）の後、全Itemのdistinctな参照（ENTRYは `offering_ref`、GOODSは `goods_ref`）を抽出し、`purchase_checkout` のresource ruleを**全てのresourceを含む1回のatomic評価**で行う（`SEC-ABU-013`）。1 requestは、各distinct resourceのcounterに1件ずつ記録する（quantityには依存しない）。どれか1つのresourceでも上限に達していれば、全resourceのcounterを記録せず `429` で拒否する。`Retry-After` は超過した全resourceの中で最長のものとする（`SEC-ABU-007`）。先頭のItemだけを評価して残りを評価しない構成、およびItemごとに別々の評価で記録する構成は、後方のItemのresource上限を回避したり、一部のresourceだけが記録された状態を残したりするため認めない。1回の評価に含めるresource数は、Cartの件数上限と同じ最大50である。実装のportは、1つのruleに複数のresource referenceを渡せなければならない。operationごとのresource referenceは `SPEC-110` `API-RLC-006` が定める。

**購入開始の事前確認:** 購入開始operationは、対象が公開商品で、owner relationを持たず、認可確認が `purchase.start` の確認（認証済み利用者に許可されるCapability。`SPEC-060`）だけである。事前確認と段階3は、`purchase.start` の確認が成功した後に行う（`purchase.start` の確認より前の手順（認証、メール確認、Business Profile解決。`SPEC-110` §24の手順2〜5）または `purchase.start` の確認で拒否されたrequestは、事前確認にも段階3にも到達しない。`SPEC-060` で `purchase.start` がDenyなのはGuestだけである）。段階3を `purchase.start` の確認の直後に評価すると、認証済みの少数の主体が、購入できない数量や未知の参照を指定するだけで、正規の購入者の共有商品枠（60件/分）を使い切り、未知のUUIDで大量のcounter keyも作れる。そこで、段階3の前に、DBを更新もlockもしない読取り専用の購入可否の事前確認（`API-PUR-ELG-001` と同じ判定。Order、Allocation、Hold、counter等を書かない）を全対象に行う。(1) **全対象が購入可能**と判定され、かつ事前確認で読んだ各対象の現在の単価と要求数量から求めた合計が `SPEC-030` `BR-SAL-011` の金額の上限（通貨の最小単位で99,999,999）以下の場合だけ、その対象の参照について段階3を評価する。合計は、`SPEC-110` §28 と同じく中間値を正確に扱える整数演算で求め、`currency` は見ない（通貨が混在していても単価と数量の積を合算する。通貨の混在は手順8で `SPEC-110` `API-PUR-CART-001` のCurrencyの `500` となる。`UCR-030-006`）。(2) 1つでも存在しない、または購入条件を満たさない対象（`purchasable=false`）がある場合、および全対象が購入可能でも (1) の合計が金額の上限を超える場合（`SPEC-110` §28 の `422 DOMAIN_RULE_VIOLATION` となる要求）は、段階3を評価も記録もせず、そのまま手順8の業務Transactionへ進む。Transactionの結果が権威であり、事前確認の結果から応答を決めない。replay・既存の結果への収束（`SPEC-110` §18.1・§52。例: 先の要求で確保が成立した後に売切れになり、同じkey・同じ内容で再送された場合）に当たる場合は、その規則の応答を返す。Transactionの判定で不成立が確定した場合に、各Operationの定める権威的な不成立の応答（例: `API-PUR-CART-001` は `409 STATE_CONFLICT` の `item_failures`、`API-PUR-ENTRY-001` は `SPEC-110` `API-PUR-ENTRY-001` のConflictの対応）を返す（`UCR-110-016`）。(3) 事前確認は非公開と不存在を区別しない（`NOT_PUBLIC_OR_NOT_FOUND`）。段階3のkeyは存在する公開商品だけから作られ、keyの数はカタログの商品数で抑えられる。(4) 事前確認とTransactionの間に状態が変わりうる。事前確認が購入可能でもTransactionが失敗した場合、段階3は記録されたままである（`SEC-ABU-013`）。事前確認が購入不可でもTransactionが成功した場合、その1件は段階3を通らない。Transactionが権威であり、事前確認は段階3の対象を絞るための補助である。(5) 事前確認のDB readは、段階2のsubject rule（3回/10秒、12回/分）で抑えられる。残る影響: 購入可能な商品を指定する認証済みの複数主体は、共有商品枠を消費できる。これは実際の在庫確保を伴う操作であり、枠の公平性ではなく在庫確保の悪用として別の対策が必要である（`SEC-ABU-032`）。

**SEC-ABU-030:** Webhook classのglobal rule（`stripe_webhook`、`resend_webhook` の3,000/分）は、**署名検証が成功した後**にだけ評価・記録する（段階2）。署名検証前（段階1）はwebhook source IPごとのburst / sustained ruleだけを評価する。無効な署名のrequestは、global counterを消費しない。理由は、署名を持たない第三者が複数のsource IPから無効署名のrequestを送ってglobal枠に達し、正規のStripe / Resendイベント（決済確定、Email配信結果）を検証前に `429` で拒否することを防ぐためである。署名検証成功後のglobal上限超過は `429 RATE_LIMIT_EXCEEDED`（`Retry-After`付き）とし、DB accessとReceipt作成の前に返す。Providerのretryを許可する（Receiptを正規Eventとして作らない）。署名検証はDB accessを伴わないため、無効署名のrequestは段階1のsource IP ruleで抑止され、DBへ到達しない。なお `public_read` のglobal rule（10,000/分）は認証のない公開routeのためのものであり、本規則の対象外である。

**SEC-ABU-003:** Staff Check-inは当日burstを許容するためPublic mutationより高いlimitを持つが、Staff Role / Capability検証をskipしない。

**SEC-ABU-004:** 256-bit QR tokenはbrute-force resistantであるが、unknown QR大量scanを無制限にDBへ到達させない。

### 68.1 Authentication-failure guard

token検証が成功して初めて得られるkey（Auth Subject）だけを持つclassは、無効tokenを大量に送るrequestに対してrate limitが働かない。次のguardをこれらのclassへ追加する。

| guard Class ID | 対象となるrouteのclass |
|---|---|
| `auth_failure_guard_attendee` | `purchase_checkout`、`qr_display`、`profile_mutation` |
| `auth_failure_guard_operator` | `goods_handoff`、`admin_mutation`、`role_assignment`、`high_risk_recovery` |

**SEC-ABU-020:** guardは**token検証に失敗したrequestだけ**をIPごとに数える。token検証に成功したrequestはguardのcounterに記録せず、guardの状態（そのIPの失敗数）を理由に拒否もしない。ただし、失敗数が上限に達したIP、または同時検証slotを超えて並行するIPのtokenは、署名検証の負荷を抑えるため制限枠で検証され、枠が尽きている間は検証されず `429` になりうる（`SEC-ABU-033`）。Email未検証（`EMAIL_VERIFICATION_REQUIRED`）、Authorization denial、Business Rule失敗はguardに記録しない。会場の共有Wi-Fi・キャリアNAT等で多数の正規利用者が同一IPを共有しても、正規利用者の通常requestがguardを消費しないためである。

数える「token検証の失敗」は、`Authorization` headerの欠落または形式不正、およびtokenの署名・期限・issuer等の検証で無効と判定された場合である。認証基盤に到達できないなど、tokenの有効性を判定できなかった場合は、利用者の落ち度ではないため数えない（`503 AUTH_SERVICE_TEMPORARY_FAILURE` として扱い、guardに記録しない。`SPEC-110` §21）。JWKSのrefreshが実行中または間隔内で開始できず、cacheのkeyでtokenを検証できなかった場合（`SPEC-150` `REL-AUTH-002`）も、判定できなかった場合として数えず、同じ `503 AUTH_SERVICE_TEMPORARY_FAILURE` とする。

**SEC-ABU-021:** guardは次の順で動作する。(1) 段階1（`SEC-ABU-017`）で、そのIPの同時検証slotを取得し、取得できた場合だけ、そのIPのguard counterの現在値を**読み取るだけ**で、記録も拒否もしない。読み取った結果（失敗数がlimitに達しているか）とslotの取得結果は、(3)の署名検証枠の選択にだけ使う（`SEC-ABU-033`）。(2) tokenを構造検査する（暗号処理なし。`SEC-ABU-033`）。(3) 構造検査を通ったtokenを、署名検証枠（通常枠または制限枠）で検証する（`SEC-ABU-033`）。検証はrequestごとのネットワーク通信を行わず、cacheしたtrusted keyで行う。JWKSのrefreshとcacheの期限は `SPEC-150` `REL-AUTH-002` に従い、cacheのkeyで検証できずrefreshも開始できない場合は `503 AUTH_SERVICE_TEMPORARY_FAILURE` とする（(5)の評価へ進まない）。(4) 検証に成功した場合は、guardに記録せず段階2へ進む。(5) 構造検査または署名検証に失敗した場合（`SEC-ABU-020`）だけ、そのIPのguard ruleを1回の通常の評価（`SEC-ABU-013`）として評価する。burst / sustainedのどちらにも余裕があれば、1件を記録して `401` を返す。どちらかがlimitに達していれば、記録せず `429 RATE_LIMIT_EXCEEDED`（`Retry-After`付き）を返す。すなわち、limit+1回目の失敗が `429` になる。評価は他のruleと同じくatomicで、並行する失敗requestでもlimitを超えて記録しない。(6) 同時検証slotは、(4)の場合は署名検証の完了時、(5)の場合はguardの評価（記録または `429`）の完了時に解放する。

この順序にする理由は、guardをtoken検証の前に確認して拒否すると、会場Wi-Fi・キャリアNATなど共有IPの第三者が無効tokenをlimitまで送るだけで、同じIPの正規のStaff / Administratorが有効なJWTで `goods_handoff` / `admin_mutation` 等を呼んでもtoken検証の前に `429` にされ、運営操作が止まるためである。本順序では、有効tokenのrequestは、guardの失敗数そのものを理由には拒否されない（失敗数は署名検証枠の選択にだけ使う）。ただし、失敗数がlimitに達したIP、または同時検証slotを超えて並行するIPのtokenは制限枠で検証され、制限枠が尽きている間は `429` になりうる（`SEC-ABU-033`）。無効tokenの大量送信による負荷は、構造検査と署名検証枠・同時検証slot（`SEC-ABU-033`）、失敗がlimit以降 `429` になり記録されないこと、`SPEC-150` `REL-AUTH-002` のJWKS refresh上限で抑える。残る影響として、同じIPで失敗枠が使い切られている間に**無効または期限切れのtokenを送った**正規利用者は、`401` ではなく `429` になる。有効なtokenを持つ利用者は、通常枠で検証される間（そのIPの失敗数がlimit未満で、同時検証slotに余裕がある間）と、制限枠に余裕がある間は影響を受けない（Browserはtokenの期限前に更新する。`SPEC-060` `AR-SES-006`）。

**SEC-ABU-022:** guardの2つのClass IDは、会場運用に合わせて別々の値を設定できる。各値は§68の上限を超えない。guardのlimitは「token検証失敗の回数」であり、通常requestの上限ではない。

**SEC-ABU-033:** guard対象class（§68.1）のtoken検証の負荷を、次のとおり抑える。これらのclassは段階1にIP ruleを持たず、共有IPの正規利用者を巻き込まないためにIP単位の入場制限も置かないので、検証処理そのものに上限を置く。(a) **構造検査（暗号処理なし）:** `Authorization: Bearer` の形式、tokenの長さ（最大4,096 byte）、3区間のbase64url、headerの `alg`（Security Configurationで許可されたものだけ）と `kid`、payloadの `iss` の完全一致と `exp` が未来であることを、署名検証の前に確認する。違反は無効tokenとして扱い、署名検証を行わず、guardに数える。(b) **署名検証の2つの枠と同時検証slot:** 署名検証は、通常枠または制限枠のどちらかの中でだけ実行する。**通常枠**は、段階1で読み取ったguard counterがlimitに達しておらず、かつそのIPの**同時検証slot**を取得できたrequestが使う。同時検証slotは、IPごとに最大8件のprocess-localの資源で、段階1でguard counterを読み取る前に取得し、検証が成功した場合は署名検証の完了時に、失敗した場合はguardの評価（記録または `429`）の完了時に解放する（応答の完了・打切り・接続切断のどれでも必ず解放する）。slotを設ける理由は、guard counterの読取り（段階1）と失敗の記録（検証の失敗後）が別の操作であり、同一IPの並行requestが全て、記録前の同じ失敗数（limit未満）を読んで通常枠に入り、guardのlimitを超える数の署名検証を実行できるためである。**制限枠**は、guard counterがlimitに達しているIP、または同時検証slotを取得できなかったIPのtokenが使う（slotを取得できなかったrequestは、guard counterを読み取らず、storeも呼ばない）。制限枠は、process全体で毎秒50回、かつIPごとに毎秒10回のtoken bucketである。IPごとのbucketはprocess内のメモリだけに置き、同時に最大1,024 IP分を保持し、最後の使用から60秒で破棄する。保持数が上限のときは、新しいIPのrequestを制限枠に入れず拒否する。どちらかのbucketが空の間のrequestは、署名検証を行わず `429 RATE_LIMIT_EXCEEDED`（`Retry-After: 1`）とし、guardに数えない（tokenの有効性を判定していないため）。**実際に成立する上限（設計上の上限）:** 1つのIPが同時に実行させられる通常枠の署名検証は8件以下である。並行requestが記録前の同じ失敗数を読んでも、通常枠に入れるのは8件までで、残りは制限枠に回る。1つのIPが通常枠で実行させられる無効tokenの署名検証は、guardのsustained limitの記録1件ごとに、その記録の完了前に同時に実行中だった高々7件が加わるため、1つの60秒windowで「sustained limit × 8」（canonical ceilingでは50 × 8 = 400回）を超えない。これを超える分は制限枠に回り、IPごとに毎秒10回、process全体で毎秒50回までである。**範囲（API processごとの上限）:** 同時検証slot、制限枠、bucketの保持数は、いずれもAPI processごとのprocess-localの資源であり、上記の上限は**1つのAPI processあたり**である。環境全体では、API replica数（Productionは2。`SPEC-180`）の分だけ重なり、replicaが2つなら、1つのIPの通常枠の同時実行は最大16件、1つの60秒windowで最大800回（50 × 8 × 2）、制限枠はIPごとに毎秒20回・全体で毎秒100回まで実行されうる（loadの分散比は保証しない）。一方、guard counter（失敗の記録とlimit）は共有storeにあり、環境全体で1つである（`SEC-ABU-001`）。この区別を崩さない: counterによるlimitは環境全体、署名検証の同時数と制限枠はprocessごとである。「そのIPはguardのlimitまでしか署名検証を実行させられない」とは扱わない（guardの記録は検証の失敗後であり、並行requestには効かないため）。(c) これらはprocess-localの資源上限であり、rateを数えるcounterではない（`SEC-ABU-031` と同じ位置づけで、`SEC-ABU-001` の対象外）。同時検証slot（8件）、制限枠（process全体で毎秒50回、IPごとに毎秒10回、保持1,024 IP、破棄60秒）、4,096 byteは運用判断値の固定定数で、runtime configurationの対象ではない（上流に根拠のある値ではなく、**設計判断**である）。制限枠による拒否は `rule_category=concurrency` の `rejected` として観測する（`SPEC-160` §24.1）。負荷test（`TST-RLM-004`）で、正規のNAT共有利用（同一IPの多数のStaffが同時に操作する）が制限枠へ回らないことを確認し、値を運用で見直す（変更は `SPEC-140` の変更である）。(d) 残る影響として、失敗数がlimitに達したIP、または8件を超えて並行するIPのtokenは制限枠で検証され、そのIPの枠（IPごとに毎秒10回）またはprocess全体の枠が尽きている間は、同じIPを共有する正規利用者の有効tokenも検証されず `429` になりうる。limitに達しておらず、並行も8件以下のIPの有効tokenは通常枠で検証され、影響を受けない。多数のIPに分散した無効JWTの大量送信は、IPごとのlimitの合計まで受け付けるため、application層では抑えられず、edge側の防御に委ねる（`SEC-ABU-032`）。

**SEC-ABU-023:** `SEC-ABU-020` は、Auth Subjectを持たないclass（`public_read`、`auth_form_proxy`、`auth_session`、`auth_callback`、webhook）、およびIPのkeyを既に持つclass（`self_read`、`staff_checkin`）には適用しない。これらは§68の既存IP ruleで評価される。

**SEC-ABU-024:** `auth_form_proxy` の「正規化済みlogin identifier」は、POST requestのJSON bodyの `email` fieldを正規化したものとする。bodyの読取りは、per-IP ruleの評価（段階1）がadmitしたrequestだけが行い（`SEC-ABU-031`）、先頭から最大64 KiB、読み取りは最大3秒までとする。上限超過、JSON不正、`email` の欠落、または読み取りのtimeoutによりidentifierを取り出せない場合は、**identifier ruleだけを省略**する。per-IPのburst / sustained ruleは、identifierの取り出しの成否にかかわらず常に評価する。この省略により、identifier単位のruleを巨大なbody等で回避できるが、IP単位のruleは回避できない。

identifier ruleは、**source IPと正規化済みlogin identifierの組**を1つのkeyとし、body読取り後の段階1bで評価する。HMAC-SHA256（`SEC-ABU-015`）の入力は、IPとidentifierを、境界が曖昧にならない形（長さ接頭辞付き等）で連結した値とする。identifier単独のkeyにしない。理由は、identifier単独の共有counterでは、未認証の第三者が他人のemailを指定してPOSTを繰り返すだけで、別のIPにいる本人のログイン・OTP・password resetを、`auth_form_proxy` の10経路全体で10分間 `429` にできるためである。組のkeyでは、攻撃者が消費するのは攻撃者のIPの枠だけで、別のIPにいる本人の枠には影響しない。同じIPを共有する第三者（同一NAT内）は同じ枠を共有するが、影響は同じIPの利用者に限られ、別のIPにいる本人には及ばない。

組のkeyでは、多数のIPから同一アカウントへ試行を重ねる攻撃の総量は抑えられない。application側は、1つのIPあたりの同一アカウントへの試行を5回/10分に抑え、IP全体を10回/10秒・40回/分に抑える。多数のIPに分散した試行の抑止は、Provider側のrate / bot protection（`SEC-ABU-005`）が担う。その有無と強度は外部事実であり、`SPEC-180` §17.2 #6 で確認する。本書はその強度を捏造しない。

`SEC-ABU-024` のlogin identifierの正規化は次の手順で行い、手順の結果を `SEC-ABU-015` のHMAC-SHA256の入力とする。(1) `email` が文字列でない場合（欠落、`null`、数値、配列、object）は、identifierを取り出せなかったものとして扱い、`SEC-ABU-024` に従いidentifier ruleを省略する。(2) 前後の空白（Unicodeの空白文字）を除去する。(3) Unicode NFKCへ正規化する。(4) ロケールに依存しない小文字化を行う。(5) 結果が空、または320文字を超える場合は、取り出せなかったものとして扱う。これにより、大文字小文字、前後の空白、全角半角などの表記揺れは同一のcounter keyに集約される。

この手順は、認証Providerが同一のidentifierとして扱う範囲を保証しない。Providerがこの手順より広い同値性を持つ場合（例: Provider独自のcanonicalization）、その差分の入力はidentifier ruleを回避できる。ただしper-IPのruleは回避できない。Providerの同値性は外部事実であり、本書は捏造しない。`SPEC-180` §17.2 #5 の確認結果に基づき、必要ならば正規化手順を拡張する。

**SEC-ABU-031:** `auth_form_proxy` のbody読取りは、per-IP ruleの評価（段階1）がadmitしたrequestだけに対して行う。段階1が `429` / `503` のrequestはbodyを読まず、直ちに応答して接続を閉じる（`Connection: close`）。Client IPを導出できない場合の `503`（`SEC-API-031`）や、rate limitの構成が欠けている場合の `503` を含め、bodyを読む前に返す `auth_form_proxy` の全ての拒否応答が対象である。これにより、IP上限を超えているクライアントは、本文を送信し切らないPOSTを並行させて接続・stream・memoryを占有できない。body読取りは、API process内で次の2つの上限により保護する。(1) 同時にbodyを読み取り中のrequestは、IPごとに最大3件、process全体で最大256件とする。どちらの上限を超えたrequestも、bodyを読まず `429 RATE_LIMIT_EXCEEDED`（`Retry-After: 1`）で拒否する。(2) 1 requestのbody読取りは、合計3秒・64 KiBで打ち切る（`SEC-ABU-024`）。読取りのslotは、応答の完了・打切り・接続切断のどれでも必ず解放する。これらはrateを数えるcounterではなく、接続とmemoryを守るprocess-localの資源上限であり、`SEC-ABU-001` が禁じる「process-local counterだけのProduction control」ではない（rateの制御は共有storeのIP ruleが担う）。この2つの上限による拒否はrate limit storeを呼ばず、`rejected`（`rule_category=concurrency`。`SPEC-160` §24.1）として観測する。数値（3件・256件）は運用判断値の固定定数であり、runtime configurationの対象ではない（変更は `SPEC-140` の変更である）。負荷test（`TST-RLM-004`）で、正規のNAT共有利用（同一IPの同時ログイン）が拒否されないことを確認する。

**SEC-ABU-032:** 本Part XIIIのcontrolで抑えられない既知の残余リスクを明示する。いずれも設計上の判断であり、解消には別の対策を `SPEC-140` のUCRとして定める。(1) `public_read` のglobal rule（10,000/分）は、多数のIPに分散した未認証の読取りで使い切られうる。その間、公開APIの読取りは `429` になる。DBを守るための意図した縮退であり、静的なWeb shellはCloudflare Pagesから配信され、本controlの対象外である。(2) 多数のIPに分散した同一アカウントへの認証試行の総量は、application側では抑えられず、Provider側の保護に依存する（`SEC-ABU-024`、`SPEC-180` §17.2 #6）。(3) IP単位のruleは、同じIP（同一NAT、同一IPv6 /64）を共有する利用者全員に及ぶ。共有IPの第三者は、そのIPの枠を使い切って、同じIPの他の利用者を拒否できる。会場Wi-Fiではこの範囲が広いため、共有IPで想定する人数に対する上限は運用判断で見直す（`SEC-ABU-010`）。(4) 多数の異なるIPからadmitされるrequestは、counter keyの数とRedisのmemory使用量を増やす。memory満杯は `503` でFail Closedとなり（`SEC-ABU-019`）、unlimitedにはならないが、全requestが拒否される。`maxmemory` は余裕をもって決める（`SPEC-180` `INF-RLS-004`）。(5) 購入可能な商品を指定する認証済みの複数主体は、共有商品枠（60件/分）を消費して、他の購入者を `429` にできる。これは実際の在庫確保を伴う操作であり、在庫確保（Hold / Allocation）の悪用に対する別の対策（アカウントごとの購入上限、メール確認済みの要件等）に依存する。(6) 多数のIPに分散した無効JWTの大量送信は、IPごとの通常枠（sustained limit × 同時検証slot）の合計までの署名検証を実行させる。application層の上限は `SEC-ABU-033` の制限枠までで、これを超える量はedge側の防御に委ねる。(7) 以下の「API process」は、制限枠がprocessごとであることを指す（`SEC-ABU-033`）。同じIPを共有する1台が、構造の正しい無効JWT（署名だけが無効）を送り続けると、そのIPのguardがlimitに達し、そのIPのtokenは全て制限枠（IPごとに毎秒10回）で検証される。その1台が枠を使い切る間は、同じIPの正規利用者の有効tokenも `429` になる（(3)の共有IPの残余である）。API process全体の制限枠（毎秒50回）は、IPごとの枠（毎秒10回）により、1つのIPでは使い切れない。1つのAPI processの枠を使い切るには、そのprocessへ届くlimitに達した異なるIPが5つ以上で同時に送り続ける必要があり（replicaへ分散される場合は、その分多く必要）、その間は、limitに達している他のIPの有効tokenも `429` になりうる。IPごとのbucketの保持数（1つのAPI processあたり1,024 IP）が、制限枠を使う多数のIP（IPv6は/64単位）で埋まっている間は、新たにlimitに達したIPのtokenは、有効でも制限枠に入れず `429` になる（保持は最後の使用から60秒で破棄されるまで続く）。limitに達しておらず、並行も8件以下のIPの有効tokenは通常枠で検証され、影響を受けない。5つ以上のIPの協調と、多数のIPに分散した送信は、application層では抑えられず、edge側の防御に委ねる。

**SEC-ABU-025:** 段階1（`SEC-ABU-017`）、段階1b、および `auth_form_proxy` のbody読取り上限（`SEC-ABU-031`）の `429` / `503` はCORS処理より前に返りうる。この応答では、requestの `Origin` がexactなWeb originと完全一致する場合に限り、その値を `Access-Control-Allow-Origin` に返し、`Vary: Origin` と `Access-Control-Expose-Headers: X-Request-Id, Retry-After` を付ける。これによりBrowserが `Retry-After` を読める。一致しない場合、またはOriginがない場合はCORS headerを付けない。`*` は返さない（`SEC-API-006`）。`/api/v1/*` では `Access-Control-Allow-Credentials` を付けない（`SEC-API-007`）。認証中継 `/auth/*` では、exactなWeb originに対してだけ `Access-Control-Allow-Credentials: true` を付ける（§30。`/auth/*` のcredentialed CORS）。

## 69. Auth provider abuse boundary

Neon Authへのdirect provider trafficはHono rate limiterで完全には制御できない。

**SEC-ABU-005:** Signup / Login / Password reset UIにapplication-side per-IP guardを置き、同時にNeon Authが提供するprovider-side rate / bot protectionをProductionで有効化する。

**SEC-ABU-006:** Provider-side limit値を本書が外部事実として捏造しない。Provider limit変更があってもapplication側matrixは維持する。

## 70. 429 behavior

**SEC-ABU-007:** Rate limit超過は`429 RATE_LIMIT_EXCEEDED`（`SPEC-110` §21）とし、整数秒の`Retry-After`を必ず返す。値は、超過した全ruleの中で「再びadmitされるまでの秒数」が最長のものを1秒単位に切り上げた値（最小1）とする。responseにcounter key、どのruleに該当したか、Email、Auth Subject、raw IP historyを含めない。

**SEC-ABU-008:** 429を返したrequestから新しいOrder、Allocation、Hold、Refund、Token、Check-in、Handoff、Role Assignment、Notification mutationを成立させない。

**SEC-ABU-009:** Rate limit failureを`AUTHORIZATION_DENIED`やresource existence responseへ変換せず、security control failureとして一貫して扱う。「上限超過」（`429 RATE_LIMIT_EXCEEDED`）と「判定不能」（`SEC-ABU-019` の `503 TEMPORARY_UNAVAILABLE`）を別の結果として区別し、互いに読み替えない。

---

# Part XIV — Administrator / Staff Security

## 71. Route guard / protected response

**SEC-ADM-001:** `/admin/*` と `/staff/*` は静的shellから開始し、Hono APIがJWT / Principal / Capabilityを検証して認可したprotected dataだけをrenderする。Web SSRで保護すると仮定しない。

**SEC-ADM-002:** Admin / Staff responseは`no-store`とし、shared cacheへCustomer / operational dataを保存しない。

**SEC-ADM-003:** Admin != Staff inheritanceを維持する。AdministratorだけのactorにStaff scanner / Handoff execute operationを許可しない。

## 72. High-risk operation common control

次をHigh-riskとする。

- full Refund
- Karaoke Reservation cancellation
- QR rotation
- Inventory adjustment
- Slot generation / edit / stop / resume
- Public Content publish / archive
- Role grant / revoke
- Notification retry / cancel / recipient refresh
- Consistency Reviewからのexplicit recovery action
- operation-specific recovery command `API-ADM-REC-003〜007`（`SPEC-110 §48.5`）
- Goods Handoff completion
- Entry / Karaoke Check-in

High-risk mutationは最低限次を要求する。

1. HTTPS
2. valid current Session
3. §29〜30のCookie / Bearer分離とexact Origin validation at Railway boundary
4. Hono APIでcurrent Authentication / Role / Capability再評価
5. Zod allowlist validation
6. current Domain state再取得
7. operation-specific idempotency / consume-once rule
8. DB transaction / constraint
9. safe result / no secret disclosure

**SEC-ADM-004:** UI confirmation dialogは上記1〜9の代替ではない。

## 73. Operation-specific controls

| Operation | Security-specific requirement |
|---|---|
| Full Refund | full amount Server-side derive、required Idempotency-Key、Unknown Resultでduplicate禁止 |
| Reservation cancellation | explicit recovery context、current `CONFIRMED`、Ticket lock、Slot `SOLD`維持 |
| QR rotation | confirmed compromise / authorized recovery、new raw tokenをAdminへ返さない |
| Inventory adjustment | Client absolute inventoryをAuthorityにせず、allowlisted operation / current counter / invariant |
| Slot mutation | Scope / overlap / sold/held stateをServer-side再検証 |
| Public Content publish/archive | plain-text renderer、current publication state、no raw HTML |
| Role grant/revoke | target profile ref、no self mutation、last Administrator protection |
| Notification retry | `FAILED_RETRYABLE`のみ、`SENT`不可、Unknown Result blind retry不可 |
| Notification cancel | Provider Acceptance前のみ、source Business state不変 |
| Staff Check-in | `STAFF` + capability + purpose + atomic single-use |
| Goods Handoff | Staff `goods_handoff.execute` と Admin `goods_handoff.manage` を分離、Admin→Staff inheritanceなし、current `PENDING` / `FULFILLABLE`、one-time completion、generic state input / direct VOID / undo不可 |
| Entry Offering sales config | `entry_sales.manage` + active `ADMINISTRATOR` server-side再評価、price / capacityはserver-side、`held + committed <= capacity`、`tickets.manage.read` / `recovery.exception.execute`で代替不可 |
| Karaoke Sales Configuration | `karaoke_sales.manage` + active `ADMINISTRATOR`、standard 15+5 read-only、Slot individual state editorとして使用不可 |
| Admin authoritative read / filter | authorization後の `SPEC-110 §41 / §48.3` server-side query allowlistのみ、public API / client cacheで代用不可 |
| Recovery commands | `API-ADM-REC-003〜007` のoperation-specific precondition + `recovery.exception.execute`、same Business Cause / provider key、secret / provider raw body非公開 |
| Consistency Review | `recovery.review`はreadのみ。mutationはexplicit recovery operation + `recovery.exception.execute` |

## 74. Staff minimal data

**SEC-ADM-005:** Staff responseは `SPEC-060` / `SPEC-130` のMinimal Staff Dataだけを返す。

Staffへ返してはならない。

- Customer全Order履歴
- Email address
- Auth Subject
- Role history
- payment provider response
- raw QR token after scan result
- unrelated Entry / Karaoke / Goods history

**SEC-ADM-006:** Staff scanner UIのresult stateとAdmin detail stateを同じpayloadへ統合して過剰dataを返さない。

## 75. Consistency Review security boundary

**SEC-ADM-007:** Consistency Reviewは「不整合だから自由編集してよい」状態ではない。

**SEC-ADM-008:** `recovery.review` actorはread-only。Business mutationには対象operationが `SPEC-110` / `SPEC-150`で明示され、`recovery.exception.execute`とcurrent stateが成立することを要求する。

**SEC-ADM-009:** Review解消のために直接DB console操作を通常Admin UIの代替手段として仕様化しない。

## 76. SPEC-130 canonical operation protection

**SEC-ADM-010:** Canonical化済みのsales capability / Admin・Staff Handoff API / authoritative read・filter / recovery commandのいずれも、Browser direct DB access、generic admin endpoint、`recovery.exception.execute`の目的外流用で代替しない。`UCR-130-005`（operational index）のみ `DEFERRED_NONBLOCKING` として残す。

---

# Part XV — Personal Data / Privacy Boundary

## 77. Data minimization

**SEC-PII-001:** Business Profileへ業務要件に存在しない氏名、住所、電話番号等のPII fieldをSecurity都合で追加しない。

**SEC-PII-002:** Customer identificationは可能な限りPublic Reference / operational stateを使用し、Auth Subjectをnormal UI identifierとして表示しない。

**SEC-PII-003:** StaffへEmailを返さない。

## 78. Email masking

Admin Notification viewでrecipient Emailを表示する必要がある場合はmaskする。

Canonical masking:

```text
local-part length >= 2: first character + "***" + "@" + domain
local-part length = 1: "***@" + domain
```

例:

```text
alice@example.com -> a***@example.com
x@example.com     -> ***@example.com
```

**SEC-PII-004:** masked Emailをrecipient authority / equality checkへ使用しない。表示専用である。

**SEC-PII-005:** full recipient snapshotはEmail worker / authorized server recovery logicだけが読み、Admin APIへ通常返さない。

## 79. QR / provider PII

**SEC-PII-006:** raw QR tokenはPIIそのものではなくてもcredential-like sensitive dataとしてPII同等以上にredactする。

**SEC-PII-007:** provider response body全文を保存しない。必要なprovider ID、safe status code、allowlisted error codeだけを保持する。

## 80. Logs / errors

Client response / operational logへ次を含めてはならない。

- Password / reset token / verification token
- access / refresh token
- Session Cookie value
- CSRF token
- Stripe / ZeptoMail / Neon / DB Secret
- raw QR payload
- `protected_token_material`
- QR HMAC key / digest input
- full recipient Email where不要
- SQL / database connection string
- raw provider response body
- Internal bigint ID in Client-facing log context

**SEC-PII-008:** `request_id` はClientへ返してsupport correlationへ利用してよい。

## 81. Production / nonproduction / support copy

**SEC-PII-009:** Screenshot、CSV、support export等でCustomer dataを外部copyする機能は既存Requirementがないため通常Capabilityとして追加しない。

**SEC-PII-010:** support調査で一時copyが必要な場合も、least data subset、access restricted storage、7日以内削除をSecurity minimumとする。Audit taxonomyは`SPEC-160`が定義する。

## 82. Retention / account deletion boundary

法的保存期間等の外部事実は本書で捏造しない。

**SEC-PII-011:** Order / Payment / Ticket / Reservation / Check-in / Handoff / Notification historyをAccount deletionの副作用としてcascade hard deleteしない。`SPEC-100`のhistory retention ruleを維持する。

**SEC-PII-012:** Privacy operationが将来Requirementとして追加される場合、financial / entitlement historyを保ったidentity detach / anonymizationとして上流Canonical Ownerで定義し、SPEC-140からad-hoc SQL deleteを追加しない。

**SEC-PII-013:** Retention期間が外部policyで決定されていないDataについて、「無期限にsecondary copyを増やす」ことを禁止し、primary Business history以外のsupport export / temporary artifactには§81の7日上限を適用する。

---

# Part XVI — Error Disclosure / Security Failure

## 83. Error response boundary

`SPEC-110` のcommon error envelopeを維持する。

**SEC-ERR-001:** Clientへ次を返さない。

- stack trace
- SQLSTATE raw detail
- SQL text
- Internal bigint ID
- Secret
- raw QR token
- full recipient Email where unnecessary
- provider response body
- DB connection information
- filesystem path
- infrastructure hostname / internal topologyの不要detail

**SEC-ERR-002:** Validation error `details` はallowlisted field name / generic reasonまでとし、raw rejected credentialやQR payloadをechoしない。

**SEC-ERR-003:** unexpected errorは`INTERNAL_ERROR`または既存safe codeへmapし、exception messageをそのままClientへ流さない。

## 84. Security failure matrix

| Failure | Required result | Forbidden behavior |
|---|---|---|
| Auth verification unavailable | `503 AUTH_SERVICE_TEMPORARY_FAILURE`相当 | stale/unverified identityで続行 |
| invalid / expired token | `401` | refresh不能tokenをgrace accept |
| Email unverified | `403 EMAIL_VERIFICATION_REQUIRED` | protected operation実行 |
| Role resolution DB failure | `503` | cached roleでprivileged mutation |
| Authorization denied | `403` or owner-safe `404` | partial mutation / resource detail leak |
| DB unavailable | `503 DATABASE_TEMPORARY_FAILURE` | Provider side effectをblind start |
| Stripe unavailable | existing Order保持 / temporary failure | paid / failedと断定 |
| Stripe result unknown | Review / pending | duplicate Checkout / Refund |
| ZeptoMail unavailable | Notification failure only | source Business rollback |
| ZeptoMail result unknown | `UNKNOWN_RESULT` | 再送（同じ・新しいProvider Correlation Key） |
| QR key unavailable | QR display / scan fail closed | plaintext DB fallback / new token自動発行 |
| Webhook signature invalid | `400` | receipt / Business state mutation |
| CORS / CSRF failure | `403` | Hono mutation forward |
| rate limit exceeded | `429 RATE_LIMIT_EXCEEDED` + `Retry-After` | Domain state mutation |
| rate limit store unavailable / timeout / 実行不能 | `503 TEMPORARY_UNAVAILABLE` | unlimited / rule skip / process-local counterだけでの継続 / Domain state mutation |
| Security Configuration invalid | service not Ready | insecure defaultで起動 |
| required Secret missing | service not Ready | featureだけverification bypass |
| key rotation incomplete | affected operation fail closed / review | unknown keyをcurrentで復号試行 |
| CSP build hash / header validation failure | artifact公開を停止し、既知の正常deploymentを維持 | CSPなしでserve |

**SEC-ERR-004:** Security dependency failureを理由に既に確定済みBusiness Dataを削除・取消・巻き戻ししない。

## 85. Security Configuration validation

Production startup / readinessで最低限次を検証する。

- `APP_BASE_URL` is absolute HTTPS canonical origin
- allowed Host / Originのexact list
- Neon issuer / JWKS configuration存在
- access token lifetime policyが900秒以下
- DB TLS required configuration
- Stripe Secret / webhook secret存在（webhook secretは `SPEC-180` `INF-PRV-005`。currentが存在し、previousがcurrentと同じ値でない）
- ZeptoMail Send Mail token / Webhook Authentication Key存在
- current QR key versionとHMAC / AEAD key両方存在
- duplicate QR key versionなし
- rate limitがpositiveかつ§68上限以下（`SEC-ABU-010`。全Class IDの値が揃っていること）
- rate limit store connection credentialとcounter HMAC key（current versionを含む）が存在し、storeへ接続でき、必要なscriptを実行できること
- list cursor HMAC key（current versionを含む）が存在し、形式が正しいこと（`SPEC-180` `INF-SEC-007`）
- Client IP導出のtrusted proxy設定が明示されていること（`SEC-API-030`）
- Productionでdebug / public source map無効

**SEC-ERR-005:** validation failureはwarningだけで起動継続しない。

---

# Part XVII — Dependency / Third-party Integration Security

## 86. Outbound network allowlist

**SEC-DEP-001:** Server-side outbound requestはNeon Auth、Stripe、ZeptoMail等、既存Architectureで必要なconfigured Provider endpointに限定する。Client-supplied URLをserver fetchしない。

**SEC-DEP-002:** HTTPS certificate verificationを無効にする`rejectUnauthorized=false`相当をProductionで使用しない。

## 87. Dependency integrity

**SEC-DEP-003:** JavaScript / TypeScript dependencyは`pnpm-lock.yaml`でversion / integrityを固定し、Production buildでfloating branch / unpinned Git dependencyを使用しない。

**SEC-DEP-004:** 新dependencyは既存機能で代替不能な必要性を確認し、特にAuth、crypto、QR、webhook parserでは自作primitiveより標準library / Provider official SDKを優先する。

**SEC-DEP-005:** package install scriptを無条件trustしない。必要なinstall scriptだけをrepositoryで明示allowし、CI / buildのSecret exposureを最小化する。

**SEC-DEP-006:** Vulnerability scan / dependency alertのevent taxonomyは`SPEC-160`、deployment gateは`SPEC-180`が具体化するが、known critical vulnerabilityを無視してProduction deployを正当化しない。

## 88. Cryptographic primitive rule

**SEC-DEP-007:** custom cipher、custom hash construction、home-grown JWT signature、手書きWebhook signature parserを作らない。

使用primitive:

- CSPRNG: platform cryptographic RNG
- HMAC: HMAC-SHA-256
- QR encryption: AES-256-GCM
- payload fingerprint: SHA-256 where non-secret integrity fingerprintで十分
- JWT: JOSE standard + trusted Provider keys
- Webhook: Provider official verifier / documented compatible verifier

---

# Part XVIII — Traceability

## 89. System Invariant trace

| Invariant | Security control |
|---|---|
| `INV-010-01` 購入情報を失わない | `SEC-PAY-*`, `SEC-ERR-004` |
| `INV-010-02` Orderを二重確定しない | `SEC-PAY-008〜015`, `SEC-API-*` |
| `INV-010-03` Ticketを二重発行しない | `SEC-AZ-*`, `SEC-PAY-*`, DB unique維持 |
| `INV-010-04` Karaoke枠二重販売防止 | `SEC-ADM-004`, `SEC-API-011〜019`, Domain / DB再評価 |
| `INV-010-05` QR二重利用防止 | `SEC-QR-018〜020` |
| `INV-010-06` Email失敗でRollbackしない | `SEC-EML-016〜020`, `SEC-ERR-004` |
| `INV-010-07` 確定と権利発行を中途半端にしない | `SEC-PAY-*`, Security failure fail closed |
| `INV-010-08` Ownership / Authorization | `SEC-AUTH-*`, `SEC-AZ-*` |
| `INV-010-09` Client金額非Authority | `SEC-PAY-003`, `SEC-API-013` |
| `INV-010-10` 外部再送耐性 | `SEC-PAY-008`, `SEC-EML-014〜017`, `SEC-ABU-*` |

## 90. Functional Requirement trace

| Requirement group | Primary security rules |
|---|---|
| `FR-AUTH-*` | `SEC-AUTH-*`, `SEC-ABU-005〜006`, `SEC-ERR-*` |
| `FR-ADM-*` | `SEC-AZ-*`, `SEC-ADM-*`, `SEC-PII-*` |
| `FR-STF-*` | `SEC-AZ-004`, `SEC-QR-015〜020`, `SEC-ADM-005〜006` |
| `FR-EML-*` | `SEC-EML-*`, `SEC-PII-004〜007` |
| `FR-XFN-001〜007` | `SEC-TRU-*`, `SEC-AUTH-*`, `SEC-AZ-*`, `SEC-DB-*` |
| `FR-XFN-008〜018` | `SEC-PAY-*`, `SEC-QR-*` |
| `FR-XFN-019〜021` | `SEC-EML-*`, `SEC-ERR-004` |
| `FR-XFN-024〜025` | `SEC-ADM-*`, `SEC-ERR-*` |
| `FR-XFN-026〜032` | current-state再評価、Fail Closed、error redaction |
| `FR-XFN-033` | `SEC-KEY-*` |

## 91. Domain / Auth / Payment / QR / DB / API / Email / Admin trace

| Upstream | Security connection |
|---|---|
| `BR-USR-*` | `SEC-AZ-002〜014`, `SEC-PII-*` |
| `BR-CHK-*` | `SEC-QR-018〜020` |
| `BR-NTF-*` | `SEC-EML-001〜020` |
| relevant `DI-030-*` | Fail Closed / duplicate side effect prevention |
| `AR-*` | `SEC-AUTH-*`, `SEC-AZ-*` |
| Role / Capability Matrix | `SEC-AZ-004〜016`, `SEC-ADM-*` |
| `PAY-*` | `SEC-PAY-*` |
| `TQR-*` | `SEC-QR-*` |
| `DB-*` | `SEC-DB-*`, `SEC-QR-003〜011` |
| `API-*` | `SEC-API-*`, `SEC-ERR-*`, `SEC-ABU-*` |
| `EML-*` | `SEC-EML-*` |
| `PG-ADM-*`, `PG-STF-*` | `SEC-WEB-*`, `SEC-ADM-*` |
| `ADM-*`, `STF-*`, `OPS-*` | `SEC-ADM-*`, `SEC-PII-*`, `SEC-ERR-*` |

---

# Part XIX — Security Acceptance Criteria

## 92. Authentication / Session acceptance

1. Protected Hono requestはdecode-only JWTでAuthentication成功しない。
2. issuer / signature / expiry等のvalidation failureはFail Closedになる。
3. access token lifetimeがProductionで900秒を超えない。
4. Session credential CookieはSecure / HttpOnly / SameSite=Lax / host-onlyである。
5. Session credentialがlocalStorage / URL / 本システム所有`app` / `auth_read`に存在しない。Provider管理`neon_auth`への保存と区別する。
6. Login / LogoutでProviderのSession / CSRF lifecycleを維持し、SPAの古いJWT / protected cacheを破棄する。
7. Logout後にprotected responseをshared cache / BFCacheから操作可能なまま再利用しない。

## 93. Authorization acceptance

1. Clientのrole / profile / owner申告で権限が上がらない。
2. Public Referenceのみで他者resourceへ到達できない。
3. owner mismatchは404でexistenceを漏らさない。
4. AdministratorはSTAFFを自動継承しない。
5. Role revokeは次のprivileged requestから反映する。
6. self Role mutationとlast Administrator lossを防止する。
7. `recovery.exception.execute`がgeneric bypassになっていない。

## 94. Web / API acceptance

1. Production CSPに`unsafe-eval` / script `unsafe-inline`がない。
2. `frame-ancestors 'none'` + `X-Frame-Options: DENY`でAdmin / Staff clickjackingを防ぐ。
3. Cookieを使う認証中継はProvider CSRF / state + exact Origin、業務mutationはCookie認証なしのBearer JWT + exact Originを要求する。
4. Hono protected APIにwildcard credentialed CORSがない。
5. normal JSON / QR / Stripe / ZeptoMail webhook body size limitが適用される。
6. all path/query/bodyにRuntime Validationが存在する。
7. mass assignmentでServer-owned fieldを更新できない。
8. raw SQL value / identifier injection pathがない。
9. absolute URLがHost headerから生成されない。

## 95. Database / Secret acceptance

1. `app_runtime`とmigration principalが分離される。
2. Browser / Data API向けの実在roleとPUBLICが`app` / `auth_read`へ直接アクセスできない。
3. runtime principalがDDL / generic DELETE / superuser privilegeを持たない。
4. DB TLS certificate validationを無効化していない。
5. Production SecretがClient bundle / source control / nonproductionへ存在しない。
6. missing Secret / invalid Security ConfigurationでserviceがReadyにならない。
7. routine Secret rotationが180日以内、compromise時は即時である。

## 96. Stripe acceptance

1. card number / CVCを本システムが保存しない。
2. amount / currencyはServer-side Order Snapshotから生成する。
3. success URLだけでOrderを確定しない。
4. Stripe webhook raw body signature + 300秒timestamp toleranceを検証する。
5. verified Event IDをdedupeする。
6. Refundはfull only + required idempotencyである。
7. Provider result unknownでduplicate Refundを作らない。
8. Stripe receipt URLは `SEC-PAY-017` の照合をすべて満たす場合だけ表示し、`STRIPE_RECEIPT_ALLOWED_HOSTS` が空なら表示しない。
9. 署名検証の成功の後に、JSONとして読めない、provider eventの形を満たさない、`livemode` が当該環境のStripe modeと一致しない、トップレベルの `account` が欠落・nullのいずれでもないEventは、`400 WEBHOOK_SIGNATURE_INVALID` で拒否し、Webhook Receiptを作らず、Review boundaryへ送らない（`SEC-PAY-012`）。

## 97. QR acceptance

1. QR random componentが256-bit CSPRNGである。
2. lookup digestがHMAC-SHA-256である。
3. raw token plaintextをDB columnへ保存しない。
4. protected materialがAES-256-GCM / 96-bit nonce / 128-bit tagである。
5. HMAC keyとAEAD keyを分離する。
6. key version rotationでraw token互換を保ったrewrapが可能である。
7. raw tokenがlog / URL / Admin responseへ出ない。
8. Staff scan inputがBrowser persistent storageへ残らない。
9. purpose + Staff auth + current state + atomic consume-onceでCheck-inする。

## 98. Email acceptance

1. recipient authorityがBusiness Profile → Auth Subject → Neon Authである。
2. Client / Stripe Emailをrecipient authorityにしない。
3. Adminにfull recipient Emailを通常表示しない。
4. Email linkにSecret / raw QR / auth tokenを含めない。
5. Template contextがZod + escaped renderingを通る。
6. ZeptoMail webhook raw body signature + timestamp tolerance（過去24時間・未来300秒。`SEC-EML-013`）を検証する。
7. verified `webhook_request_id`をdedupeする。
8. `UNKNOWN_RESULT`をblind resendしない。
9. Email failureでBusiness TransactionをRollbackしない。
10. 業務通知用Agent以外の `mailagent_key` のWebhook eventをNotification / Attemptへ適用しない（`SEC-EML-019`）。

## 99. Admin / Staff / Privacy acceptance

1. `/admin/*`, `/staff/*`のprotected responseがno-storeである。
2. High-risk actionがCSRF / current Role / Capability / current state / idempotencyを通る。
3. UI confirmationだけでoperationが成立しない。
4. StaffへEmail / Auth Subject /無関係Customer履歴を返さない。
5. Public Contentはplain textとしてescaped renderされraw HTMLを実行しない。
6. Client errorへstack / SQL / Internal ID / Secret / raw QR / full Emailを返さない。
7. rate limit 429でDomain stateを変更しない。
8. Security control評価不能時に権限を推測せずFail Closedとする。
9. rate limitが任意のwindowで上限を超えてadmitしない（sliding window log）。1つでも超過したruleがあれば、その評価のcounterを記録せず拒否する。
10. rate limit storeの障害時に `503 TEMPORARY_UNAVAILABLE` でFail Closedとし、unlimited / rule skipをしない。
11. counter keyにraw IP / Email / Auth Subject / QR / tokenを含めず、HMAC-SHA256 hashだけを使う。
12. Authentication-failure guardはtoken検証失敗だけを数え、有効tokenのrequestを消費せず、guardの失敗数そのものを理由に有効tokenのrequestを拒否しない（失敗数がlimitに達したIPの有効tokenは制限枠で検証され、制限枠が尽きている間は `429` になりうる。`SEC-ABU-033`）。
13. 未認証の第三者が、他人のemailを指定するだけで、別のIPにいる本人の認証操作を `429` にできない（identifier ruleは (IP, identifier) の組）。
14. 複数Itemのrequestは、全Itemのdistinct resourceの上限を1回のatomic評価で確認する。
15. IP上限を超えているクライアントは、body読取りの接続・memoryを占有できない。公開readiness endpointはDB / Redisへの検査を増やさない。
16. IPv6はaddressを変えてper-IP ruleを回避できない（/64に集約する）。残余リスクは `SEC-ABU-032` に明示する。
17. 無効JWTの署名検証の負荷は、構造検査、IPごとの同時検証slot（8件）、署名検証の2つの枠（通常枠、制限枠）で抑える。並行requestがguard counterの記録前の失敗数を読んでも、1つのIPが1つのAPI processの通常枠で同時に実行できる署名検証は8件までである（API processごとの上限で、環境全体ではreplica数倍。guard counterは共有storeで環境全体で1つ。`SEC-ABU-033`）。guardの上限に達したIPでも、有効tokenは制限枠（IPごと、process全体）が尽きていない限り検証される。
18. 購入不成立の要求（全対象が購入可能でも合計が金額の上限を超える要求を含む。`UCR-030-006`）は共有商品枠を消費せず、未知のUUIDでcounter keyを増やせない。UUIDの表記揺れは同じcounter keyに集約される。

---

# Part XX — Failure / Recovery Boundary to SPEC-150

## 100. SPEC-150へ委譲する事項

`SPEC-150` は本書のSecurity boundaryを変更せず、次を具体化する。

- retry count
- exponential / fixed backoff
- jitter
- timeout / deadline handling
- queue cadence
- Provider reconciliation
- transaction retry
- Consistency Review resolution
- recovery runbook
- stuck job / stuck Order / stuck Refund detection
- Auth outage / Role bootstrap recovery
- QR key rotation incomplete recovery
- Provider result unknown recovery
- degraded dependency restoration

**SEC-ERR-006:** `SPEC-150` のRecoveryは、本書でFail Closedとしたconditionに「availabilityのためのbypass」を追加してはならない。

---

# Part XXI — Upstream Change Request

## 101. SPEC-140新規Upstream Change Request

本書作成時点で、Security Controlを成立させるために既存Canonical OwnerのState、Role、Capability、API endpoint、Database columnを変更する必要は確認されなかった。

本書の初回作成時点では新規Upstream Change Requestを発行しなかった。後日の契約差異は下記に記録する。

理由:

- Cookie / CSP / CSRF / CORS / rate limitは `SPEC-060` / `SPEC-110` から本書へ明示委譲済み
- QR `lookup_digest`, `protected_token_material`, `protection_key_version` は `SPEC-100` に既に存在し、本書へalgorithm / key rotationが明示委譲済み
- Payment / Email webhook signature boundaryは上流に既に存在し、本書はSecurity Controlを具体化するだけである
- Database principal / grant / Secret reader boundaryはphysical business schemaを変更せず設定可能である

### 101.1 SPEC-130 UCRの反映状況

次のUCRはCanonical化済みであり、対応operationに本書のSecurity Controlを適用する。

- `UCR-130-001` Sales management Capability → `SPEC-060`
- `UCR-130-002` Entry / Karaoke Sales Configuration Admin API → `SPEC-110 §48.1 / §48.2`
- `UCR-130-003` Goods Handoff operational read / Admin command API → `SPEC-110 §40 / §48.4`
- `UCR-130-004` Admin list filter query contract → `SPEC-110 §48.3`
- `UCR-130-006` Admin read contract completeness → `SPEC-110 §41`
- `UCR-150-001` Manual recovery command → `SPEC-110 §48.5`（`API-ADM-REC-003〜007`）
- `UCR-150-002` Recovery-page wiring（SPEC-130該当範囲）→ `SPEC-110 §48.5` / `SPEC-130 §41.5`
- `UCR-170-001` Operation ID completeness → `SPEC-110 §41 / §46〜§48`（INCORPORATED）

`UCR-130-005`（Operational query index）のみ `DEFERRED_NONBLOCKING` としてcarry-forwardし、indexを先取りしない。

### 101.2 UCR-140-001 — INCORPORATED

本改訂（v2.2.0）で次の要求を本文へ取り込んだ。現在の契約は本文を正とし、以下の記録を別の契約として実装しない。本要求は本書自身を対象とし、他仕様書への新規Upstream Change Requestではない。

- **Status:** `INCORPORATED`（`SPEC-140 v2.2.0`）
- 対象: SPEC-140（§22 の `Referrer-Policy`、SEC-WEB-009、SEC-WEB-010）
- 現在の仕様（改訂前）: §22 はProduction Web responseの `Referrer-Policy` を `strict-origin-when-cross-origin` とし、`/account/*`, `/auth/*`, `/purchase/*`, `/mypage/*`, `/admin/*`, `/staff/*` だけに追加で `no-referrer` を使用するとしていた。SEC-WEB-009 は同じ6 prefixにno-store / Pragmaを要求していた。保護pathの判定に使うpathの表現（percent-encodingのdecode前か後か、大文字小文字、末尾slash）と、静的hostのheader規則・React Routerの照合との一致は規定していなかった。
- 要求する変更: `Referrer-Policy: no-referrer` を全Production Web responseへ適用する。SEC-WEB-009 の `Cache-Control` / `Pragma` は、Request pathの表記に依存させず、content-hash付きの静的asset以外の全応答へ適用する。SEC-WEB-010 のcache許可は、Browser-facing Webの静的応答には適用しないことを本文に明記する。
- 理由: 静的SPAでは、静的hostのheader規則とReact Routerとで、同じ画面を解決するpathの表現（percent-encoding、大文字小文字、末尾slash、連続slash）が異なりうる。その場合、path表記ごとにResponse headerが変わりうるため、`/%6Dypage` 等の別表記のURLで保護Pageが保護pathのheaderなしに描画されうる。pathごとの規則では別表記の網羅を前提にできない。
- 変更しない場合の影響: 別表記のURLで、Mypage等がno-store / no-referrerなしに描画されうる（SEC-WEB-009 / §22 の保護が迂回されうる）。
- 影響を受ける可能性がある仕様書: SPEC-180, SPEC-170, SPEC-050
- **本書側反映:** §22（表の `Referrer-Policy` と保護pathの文）、SEC-WEB-009。SEC-WEB-010 のcache許可をBrowser-facing Webの静的応答に適用しないことを本文に明記した。Hono API JSON responseのheaderは変更しない。
- **残作業:** なし。`SPEC-180` §13.1（Pagesの静的headers設定で本書のheaderを適用する）、`SPEC-170` `TC-STACK-008`（静的CSP / cache / headers）、`SPEC-050` §5.4 / §19.1 は変更を要しない。

### 101.3 UCR-140-002 — INCORPORATED

本改訂（v2.3.0）と `SPEC-110 v2.2.0` で次の要求を本文へ取り込んだ。現在の契約は本文を正とし、以下の記録を別の契約として実装しない。

- **Status:** `INCORPORATED`（`SPEC-110 v2.2.0` §21、`SPEC-140 v2.3.0` `SEC-API-022`）
- 対象: SPEC-110 §21
- 改訂前の仕様: SEC-API-022はunsupported methodに405、unsupported content typeに415を要求するが、SPEC-110 §21には対応する公開エラーコードがない。現行実装は両方に `MALFORMED_REQUEST` を用いHTTP statusを上書きする。
- 要求した変更: 405と415に対応する公開エラーコード、意味、retryabilityをSPEC-110のCanonical Ownerが決定し、error mappingに追加する。
- 理由: HTTP statusと公開エラーコードの対応を一意に検証可能にする。
- 決定: 405を `METHOD_NOT_ALLOWED`、415を `UNSUPPORTED_MEDIA_TYPE` とし、どちらも `Retryable=No`。405には `Allow` headerを付け、どのrouteにも一致しないpathは404 `RESOURCE_NOT_FOUND` とする。
- 影響を受ける可能性がある仕様書: SPEC-110, SPEC-140, SPEC-170
- **本書側反映:** `SEC-API-022`、§102 項目29。
- **残作業:** なし。`SPEC-110` §21、`SPEC-170` §26 の共通API contract matrixへ反映済み。

### 101.4 UCR-140-003 — INCORPORATED

本改訂（v2.4.0）と `SPEC-110 v2.3.0`、`SPEC-150`、`SPEC-160`、`SPEC-170`、`SPEC-180`、`SPEC-190` の同時改訂で次の要求を本文へ取り込んだ。現在の契約は本文を正とし、以下の記録を別の契約として実装しない。

- **Status:** `INCORPORATED`（`SPEC-140 v2.4.0` Part XIII）
- 対象: SPEC-140 Part XIII、SPEC-110 §21 / §24、SPEC-180 のInfrastructure、SPEC-150 / 160 / 170 / 190 の関連規則
- 改訂前の仕様: `SEC-ABU-001` はProductionで共有enforcement layerを要求するが、その契約（counting方式、key、評価順、失敗時の動作、設定、store）が存在しなかった。`429` に対応する公開エラーコードがなかった。SPEC-110の各API operationがどのclassに属するかの定義がなかった。
- 決定:
  1. 共有storeは、各環境のRailway projectに置く単一ノードのRedis（`SPEC-180`）。（注: `SPEC-180` v2.8.0（`UCR-180-005`）以降、Railwayは1つのprojectの中の環境別environmentとなり、storeは各環境のRailway environmentに置く。現在の配置は `SPEC-180` `INF-RLS-001` を正とする。）
  2. counting方式はsliding window log。1回の評価に含まれる複数ruleを単一のatomic操作で評価し、その評価で拒否された場合はその評価のcounterを記録しない。評価は段階ごとに独立し、後段で拒否されても前段の記録は取り消さない（`SEC-ABU-012` / `SEC-ABU-013`）。
  3. counter keyはenvironment専用keyによるHMAC-SHA256（`SEC-ABU-015` / `SEC-ABU-016`）。
  4. store障害は `503 TEMPORARY_UNAVAILABLE` でFail Closed。process-localの縮退運用は含めない（`SEC-ABU-019`）。
  5. 設定はcanonical ceilingと環境変数で持ち、staging / productionで欠落・ceiling超過をReady=falseとする（`SEC-ABU-010`）。
  6. 評価は3段階（認証前、認証後でDB accessの前、認可確認後）。共有resourceのcounterは認可確認後にだけ記録し、Webhookのglobal ruleは署名検証後にだけ記録する。Authentication-failure guardはtoken検証に失敗したrequestだけが評価する（`SEC-ABU-017` / `SEC-ABU-020`〜`023` / `SEC-ABU-029` / `SEC-ABU-030`）。
  7. 公開エラーコードは `429 RATE_LIMIT_EXCEEDED`（`SPEC-110` §21）。
  8. operationごとのclass割当は `SPEC-110` に置く。
  9. Client IP導出のtrusted proxy設定をstaging / productionで必須とする（`SEC-API-030`）。
- 影響を受ける可能性がある仕様書: SPEC-110, SPEC-150, SPEC-160, SPEC-170, SPEC-180, SPEC-190
- **本書側反映:** §36 `SEC-API-030`、§44 / §45 のSecret分類、Part XIII（`SEC-ABU-010`〜`033`、§68 Class ID、§68.1）、§84、§85、§99、§102。
- **残作業（未確認事項。仕様は外部事実を捏造しない）:** `SPEC-180` §17.2 の#1〜#7（Railway ingressのforwarded headerと信頼段数、Railway RedisのTLS提供の有無と実バージョン、`maxmemory-policy` と `maxmemory` の設定可否、認証Providerのemailの同一性、Providerのrate / bot protection、Google OAuth callbackの経路）。これらは検証gateとして管理し、Production promotionをblockする項目は `INF-RLS-008` が定める。
- **別途検討（本UCRの契約に含めない）:** store障害時のprocess-localの縮退運用、store側の高可用化。採用する場合は新たなUCRを発行する。
- **参考（SPEC-140 §68 の追加）:** `profile_mutation` class と2つの `auth_failure_guard_*` class は本UCRで追加した。値は上流仕様に根拠がなく本UCRでの運用判断であり、運用では天井以下（より厳しい方向）にのみ設定を変更できる（`SEC-ABU-010`）。

### 101.5 UCR-RLM-IMPL-003 / 004 / 005 / 006 — INCORPORATED

`UCR-140-003` の実装（`packages/security`、`apps/api`）で、仕様が定めていない判断が必要になった。実装が採用した振る舞いを、本改訂（v2.4.0。`UCR-140-003` と同じ未リリース改訂）で本文へ取り込んだ。

- **UCR-RLM-IMPL-003:** 対象 `SEC-ABU-020` / `SEC-ABU-021`。現在の仕様は「token検証に失敗したrequestだけ」を数えるとするだけで、`Authorization` header欠落・形式不正と、認証基盤への到達不能を含むかが未定義だった。決定: 欠落・形式不正・署名／期限／issuer等の無効判定を数え、tokenの有効性を判定できなかった場合は数えない。理由: 認証基盤の障害で正規利用者がguardに入る事態を避けるため。**本書側反映:** `SEC-ABU-020`。
- **UCR-RLM-IMPL-004:** 対象 `SEC-API-024` / `SEC-API-025` / `SEC-API-030`、`SPEC-180` §17.2 #1。参照するforwarded header名と、Client IPを得られない場合の扱いが未定義だった。決定: `X-Forwarded-For` の右から `N` 番目を使い、`N=0`・header欠落・段数不足・解釈不能ならdirect peer、direct peerも無ければ `503`。header名と段数は外部事実であり、`SPEC-180` のgateで確認する。**本書側反映:** `SEC-API-031`。
- **UCR-RLM-IMPL-005:** 対象 §68 の `auth_form_proxy`、`SEC-ABU-015`。login identifierの抽出元と、取り出せない場合の扱いが未定義だった。決定: POST JSON bodyの `email`（最大64 KiB・3秒）、取り出せなければidentifier ruleだけ省略しper-IP ruleは常に評価する。残るリスク: bodyを巨大にしてidentifier ruleを回避できる。IP ruleは回避できない。**本書側反映:** `SEC-ABU-024`。
- **UCR-RLM-IMPL-006:** 対象 `SPEC-110` §21 の `429` / `503` とCORS。段階1の応答はCORS処理より前に返るため、Browserが `Retry-After` を読めるかが未定義だった。決定: exactなWeb originだけを返し、`Retry-After` をexposeする。CORSの最終値の所有者は本書であるため本書に規則を置く。**本書側反映:** `SEC-ABU-025`。`SPEC-110` §21 から参照する。
- **利用者決定による上限変更（`auth_form_proxy`）:** 会場Wi-Fi等の共有IPでは、入場時に多数の来場者が同時にログインするため、`auth_form_proxy` のper-IP上限（5回/10秒、20回/分）が厳しすぎる懸念が出た。per-IP上限を **10回/10秒、40回/分** へ変更した。(IP, 正規化identifier) の組ごとの上限（5回/10分）は変更しない。これにより、同一アカウントへの試行の抑止は維持しつつ、共有IP全体の試行は2倍まで許容される。**本書側反映:** §68。値は運用判断であり、運用では天井以下にのみ変更できる（`SEC-ABU-010`）。
- **PR #41 第5回レビューによる追加（`/auth/*` の許可route）:** `/auth/*` の許可method / pathの一覧が仕様になく、実装の許可リストが唯一の一覧だったため、Operation IDのない経路を実装側だけで追加して `auth_form_proxy` として通せた。`SPEC-110` §23.1に許可表（15経路。method、path、Class）を本文として定義し、実装との完全一致をtestで検証する（`API-RLC-004`、`TST-RLM-007`）。Google OAuth callbackは外部確認（`UCR-110-002`）に依存するため表に含めない。**本書側反映:** なし（本書の `SEC-ABU-027` / `SEC-ABU-028` のClass割当と整合）。
- **PR #41 第5回レビューによる追加（store障害のアラート）:** `OBS-ALT-041` の条件が「1分に5件以上」だったため、毎分1〜4件の重要な管理requestが全件 `503` でも発火しなかった。`SPEC-160` で、最初の `store_unavailable` で通知する（最低件数なし。dedupe / cooldownは §46.1）ように変更し、request量に依存しない独立probe（`r39x_rate_limit_store_ready`）に基づく `OBS-ALT-042` を追加した。`SPEC-180` `INF-HLT-004` で、probeをrequest処理と独立して最大30秒間隔で実行することを定めた。**本書側反映:** なし（`SEC-ABU-019` のFail Closedの観測性を `SPEC-160` / `SPEC-180` が補う）。
- **PR #41 第5回レビューによる追加（共有resourceの記録位置）:** resource / QR digest ruleをtoken検証後・認可確認前（最初のDB accessの前）に記録すると、有効なJWTを持つ一般利用者が `API-ADM-ROL-002` の `target_profile_ref` や `high_risk_recovery` のtarget、他人のTicketを指定して、正規の管理者・Staff・所有者の共有枠を消費し `429` にできる。resource単位のcounterを認可確認後（`SPEC-110` §24の手順6 / 7の後、手順8の前）の**段階3**に移し、未認可のrequestは段階3のcounterに到達しないようにした。DB保護のためのIP / subject ruleは、従来どおり段階1・段階2でDB accessの前に評価する。**本書側反映:** `SEC-ABU-017`、`SEC-ABU-013`、`SEC-ABU-026`、`SEC-ABU-029`。
- **PR #41 第5回レビューによる追加（Webhookのglobal rule）:** Webhookのglobal rule（3,000/分）を署名検証前の段階1で記録すると、署名を持たない第三者が複数のsource IPから無効署名のrequestを送るだけでglobal枠に達し、正規のStripe / Resendイベントを検証前に `429` にできる。global ruleを署名検証成功後の段階2に移し、署名検証前はsource IP ruleだけとした。**本書側反映:** `SEC-ABU-017`、`SEC-ABU-030`。
- **PR #41 第4回レビューによる追加（`auth_callback`）:** `GET /auth/verify-email` と `GET /auth/magic-link/verify` が `auth_form_proxy`（当時の案はIP 5回/10秒、20回/分。下の上限変更を参照）に残ると、共有IPでログイン試行・メール確認・Magic Link完了が上限の件数続くだけで、次の有効な確認リンクが429になる。この2つの認証完了GETを新しいClass `auth_callback`（IP 30回/10秒、120回/分）に分け、認証試行用のcounterから独立させた。OTPのVerify（POST）は総当たり対象となるため `auth_form_proxy` に残した。**本書側反映:** §68、`SEC-ABU-023`、`SEC-ABU-028`。値は運用判断であり、運用では天井以下にのみ変更できる（`SEC-ABU-010`）。
- **PR #41 レビューによる追加（`auth_session`）:** `/auth/*` 全体を `auth_form_proxy`（当時の案はIP 5回/10秒、20回/分）に割り当てると、`GET /auth/get-session` 等の正規のセッション参照が、共有NATの数人分で429になる。セッション参照・終了を新しいClass `auth_session`（IP 100回/10秒、600回/分）に分け、認証試行は `auth_form_proxy` に残した。**本書側反映:** §68、`SEC-ABU-023`、`SEC-ABU-027`。値は運用判断であり、運用では天井以下にのみ変更できる（`SEC-ABU-010`）。
- **PR #41 第6回レビューによる追加（複数Itemのcart）:** `API-PUR-CART-001` は最大50件のItemを含むが、`purchase_checkout` のresource ruleは1つの参照しか評価できる契約がなく、1 Itemだけを評価すると残りの商品の上限を回避できた。段階3で、全Itemのdistinctな参照を1回のatomic評価に含め、1つでも超過すれば全counterを記録せず `429` とした。**本書側反映:** `SEC-ABU-029`、§68。
- **PR #41 第6回レビューによる追加（identifier ruleのDoS）:** identifier単独の共有counter（5回/10分）では、未認証の第三者が他人のemailを指定して5回POSTするだけで、別のIPにいる本人の認証操作を10分間 `429` にできた。identifier ruleを (IP, identifier) の組のkeyへ変更し、攻撃者のIPの枠だけを消費させる。多数IPに分散した試行の抑止はProvider側の保護に委ね、確認項目として `SPEC-180` §17.2 #6 を追加した。**本書側反映:** `SEC-ABU-024`、§68。
- **PR #41 第6回レビューによる追加（guardの順序）:** guardをtoken検証の前に確認すると、共有IPの第三者が無効tokenをlimitまで送るだけで、同じIPの正規のStaff / Administratorの有効なJWTの運営操作まで `429` になった。guardはtoken検証に失敗したrequestだけが評価する通常の1回の評価に変更した（確認と記録の分離とoverrunの許容を廃止）。JWKS refreshはprocess単位のsingle-flightと30秒間隔で上限を設けた（`SPEC-150` `REL-AUTH-002`）。**本書側反映:** `SEC-ABU-013`、`SEC-ABU-017`、`SEC-ABU-020`、`SEC-ABU-021`。
- **PR #41 第6回レビューによる追加（Goods Handoffのpreview）:** `API-STF-GDS-002`（read-only）が `goods_handoff` classにあり、Goods Itemごと10回/分の枠を共有していたため、同じ商品を10回previewすると直後の正規の完了が `429` になった。previewを `self_read` へ移した（`SPEC-110` `API-RLC-005`）。**本書側反映:** なし（§68の `self_read` の説明が既にStaffのread operationを含む）。
- **PR #41 第6回レビューによる追加（body読取り）:** 段階1でidentifierとIPをまとめて評価するためbodyを先に読んでいた構成は、IP上限判定より前に、本文を送信し切らないPOSTで接続・memoryを占有できた。IP ruleをbody読取りの前に評価し、identifier ruleをbody読取り後の段階1bへ分け、読取りの同時数をprocess内で制限した。**本書側反映:** `SEC-ABU-017`、`SEC-ABU-024`、`SEC-ABU-031`。
- **PR #41 第6回レビューによる追加（readiness）:** `/internal/health/ready` はrate limit対象外だが、requestごとにDBとRedisを検査すると、外部からの連打で負荷をかけられた。readinessは背景probeが更新するprocess内snapshotを返すだけとした。**本書側反映:** `SEC-ABU-018`。`SPEC-180` `INF-HLT-005`。
- **PR #41 第6回レビューへの対応時の全体確認による追加（IPv6と残余リスク）:** counter keyに使うClient IPの正規化がなく、IPv6ではaddressを変えるだけでper-IP ruleを回避でき、counter keyの数も増やせた。IPv6を/64に集約した（`SEC-API-032`）。本Partの設計で抑えられない既知のリスク（`public_read` のglobal枯渇、分散した認証試行、共有IP、Redisのkey数）を `SEC-ABU-032` に集約した。**本書側反映:** `SEC-API-032`、`SEC-ABU-032`。
- **PR #41 第7回レビューによる追加（署名検証の負荷）:** guardの上限を超えた後も、無効JWTは全件で署名検証を実行してから `429` になり、CPU負荷が無制限だった。署名検証の前に構造検査（暗号処理なし）を置き、署名検証をguardの状態に応じた検証枠（通常枠、またはprocess全体で毎秒50回の制限枠）の中でだけ実行するようにした。**本書側反映:** `SEC-ABU-020`、`SEC-ABU-021`、`SEC-ABU-033`、`SEC-ABU-032`。
- **PR #41 第7回レビューによる追加（購入不成立の共有枠消費）:** 購入開始は段階3が存在確認の前にあるため、購入できない数量や未知のUUIDを指定するだけで、共有商品枠を使い切り、counter keyを大量に作れた。段階3の前に、読取り専用の購入可否の事前確認を置き、全対象が購入可能な場合だけ段階3を評価する。**本書側反映:** `SEC-ABU-029`、`SEC-ABU-017`。
- **PR #41 第7回レビューによる追加（UUIDの表記揺れ）:** requestのUUIDは大文字・小文字を受け付けるが、counter keyの入力が正規化されておらず、同じresourceが複数のcounterに分裂した。UUID形式の参照は、検証後にlowercase canonical形式へ正規化してから重複判定とHMAC導出を行う。**本書側反映:** `SEC-ABU-015`。
- **PR #41 第7回レビューによる追加（Redis versionのgate、replicaごとのGauge）:** `SPEC-180` §17.2 #3（Redisの実version）をProduction promotionのblockに変更した（`INF-RLS-006`、`INF-RLS-008`）。`r39x_rate_limit_store_ready` に低カーディナリティの `instance` labelを付け、replicaごとのseriesとして、いずれか1 replicaが0なら `OBS-ALT-042` が発火するようにした（`SPEC-160` §42）。**本書側反映:** なし。
- **PR #41 第8回レビューによる修正（Actorの段階別の記録）:** 直前の補足が、段階2とguardの判定にも解決済みのActor（Role、Business Profile Public Reference）を要求しており、段階2はDB解決の前、guardは認証失敗の後にあるため、評価順に違反するか、Actorを推測することになった。Actorは評価の段階が持つ情報だけで決める。段階1・guard・Webhook classは `GUEST`（`actor_ref=null`）、段階2は `AUTHENTICATED_USER` と検証済みAuth Subjectのfingerprint、段階3だけが解決済みのActor TypeとBusiness Profile Public Referenceである。**本書側反映:** なし（`SPEC-160` §24.1、`SPEC-170` `TST-RLM-005`）。
- **PR #41 第9回レビューによる追加（署名検証枠が並行requestで成立しない）:** `SEC-ABU-021` は段階1でguard counterを読み取り、失敗の記録は検証失敗後の別の操作であるため、同一IPの並行requestは全件が記録前のlimit未満の失敗数を読んで通常枠で署名検証でき、「そのIPはguardのlimitまでしか署名検証を実行させられない」という断定が成立しなかった。通常枠に、IPごとの同時検証slot（8件。process-local。設計判断）を加え、slotを取得できないrequestは制限枠へ回すようにした。制限枠にはIPごとの毎秒10回の上限（process全体の毎秒50回の内数。設計判断）を加え、1つのIPがprocess全体の枠を使い切れないようにした。断定は、実際に成立する上限（同時8件、1つの60秒windowでsustained limit × 8）に直した。**本書側反映:** `SEC-ABU-017`、`SEC-ABU-021`、`SEC-ABU-033`、`SEC-ABU-032` (6)(7)、Acceptance 17。`SPEC-170` `TST-RLM-004`、`SPEC-110` §24.1。
- **PR #41 第9回レビューによる追加（`purchase_checkout` 以外のresource参照）:** `API-RLC-006` は `purchase_checkout` のresourceだけを定め、`API-KRK-SELF-003`（pathは `reservation_ref`）、`API-ADM-CNT-002`（参照なし）、`API-ADM-ROL-003`（pathは `role_assignment_ref`で、ruleは対象profile単位）等の参照が決まらなかった。`SPEC-110` `API-RLC-007` に、resource ruleを持つ全classの全Operationの参照を表で定めた（参照を持たないOperationは、resource ruleを評価せずsubject ruleだけで抑える）。`API-ADM-ROL-003` は、Role + Capabilityの確認後に対象profileを読取り専用の照会で解決してから評価する（設計判断）。owner relationを持つself operation（`API-CHK-001`、`API-ORD-002`、`API-TKT-003`、`API-KRK-SELF-003`）の段階3は、存在確認を兼ねるowner-safeな取得の後とし、「存在確認の前に評価」の適用範囲をStaff / Admin operationに限った。**本書側反映:** `SEC-ABU-015`、`SEC-ABU-017`、`SEC-ABU-029`。
- **PR #41 第9回レビューによる追加（購入開始のCapability）:** `SEC-ABU-017` / `SEC-ABU-029` が購入開始を「owner relationもCapabilityも持たない」としたが、`SPEC-060` は `purchase.start` をCapabilityと定め、`API-PUR-CART-001` 等も要求している。記述を「owner relationを持たず、認可確認は `purchase.start` の確認」に直し、事前確認と段階3を `purchase.start` の確認の後に置いた（`SPEC-110` §24.1）。**本書側反映:** `SEC-ABU-017`、`SEC-ABU-029`。
- **PR #41 第9回レビューによる追加（有効tokenとguardの記述の矛盾）:** `SEC-ABU-021`、Acceptance 12、`TST-RLM-005` が「有効tokenはguardの状態で拒否されない」と無条件に断定する一方、`SEC-ABU-020` と `SEC-ABU-033` (d) は制限枠の枯渇中の `429` を認めていた。「guardの失敗数そのものを理由には拒否されない。ただし制限枠が尽きている間は `429` になりうる」に統一した。同じIPの1台が構造の正しい無効JWTを送り続ける場合の残余リスクを `SEC-ABU-032` (7) に加えた（IPごとの枠により、1つのIPではprocess全体の枠を使い切れない。5つ以上のIPの協調は残る）。制限枠が尽きた場合の期待値を `TST-RLM-004` / `TST-RLM-005` に加えた。**本書側反映:** `SEC-ABU-021`、`SEC-ABU-032`、`SEC-ABU-033`、Acceptance 12。
- **PR #41 第9回レビューによる追加（JWKSを再取得できない場合のコード）:** `SPEC-150` `REL-AUTH-002` の追記が `503 TEMPORARY_UNAVAILABLE` とする一方、`SPEC-110` §21 は「identityを安全に検証不能」を `AUTH_SERVICE_TEMPORARY_FAILURE` と定めていた。`503 AUTH_SERVICE_TEMPORARY_FAILURE` に統一した。**本書側反映:** `SEC-ABU-020`、`SEC-ABU-021`。
- **PR #41 第9回レビューによる追加（Google OAuth callbackと外部事実）:** `UCR-110-002` の要求1（`SPEC-180` §17.2への確認項目の追加）が未反映だったため、§17.2 に #7 を追加した。後続レビューのMedium指摘への対応で、既存の全4認証方式の必須契約に合わせ、#7を必須のProduction promotion gateと明確化した（Googleログインの無効化・未提供による省略は認めない）。`SPEC-180` `INF-RLS-008` / Acceptance 53と、`SPEC-110` `UCR-110-002` を同じ条件に揃えた。確認結果は未取得であり、本書は捏造しない。**本書側反映:** なし（`SPEC-180` §17.2 #7、`SPEC-110` §23.1）。
- **PR #41 第9回レビューの再レビューによる追加（4件）:** (1) 同時検証slot・制限枠・bucket保持数はAPI processごとの資源であり、導出した上限（同時8件、400回/60秒）は1 processあたりで、環境全体ではreplica数倍であること、guard counterは共有storeで環境全体で1つであることを明記した（`SEC-ABU-033`、`SEC-ABU-032` (7)、Acceptance 17）。(2) Client IPを導出できない `503` の記録を、storeの判定ではないためeventだけで記録し、metric `r39x_rate_limit_decisions_total` に数えない（`OBS-ALT-041` を誤発火させない）形に定めた（設計判断。`SPEC-160` §24.1）。(3) IPごとのbucketの保持上限に達している間、新たにlimitに達したIPの有効tokenが `429` になる残余リスクを `SEC-ABU-032` (7) に加えた。(4) 購入開始の認可確認の位置の記述を、メール未確認・Business Profile未解決は手順3・5での拒否であり、`purchase.start` がDenyなのはGuestだけであることに合わせて直した（`SEC-ABU-029`、`SPEC-110` §24.1、`SPEC-170` `TST-RLM-004`）。
- **PR #41 第9回レビューによる追加（観測定義、テストgroup、古い記述）:** 制限枠の拒否の `class_id` とActor、(IP, identifier) ruleと `IP N/min` ruleの `rule_category`、段階1のguard読取りを判定として数えないこと、store障害時の `class_id` を `SPEC-160` §24.1 に定めた。`TST-RLM-*` のgroup割当（G1 / G4 / G5 / G7。新しいgroupは定義しない）を `SPEC-170` `TST-RLM-010` と `SPEC-180` `INF-TST-004` に定めた。Acceptance 9、§101.4、§101.5、`SPEC-110` / `SPEC-160` / `SPEC-170` / `SPEC-180` の記録とAcceptance、probeの記述（接続とscript実行）、`TST-RLM-004` の句点の古い記述を修正した。**本書側反映:** Acceptance 9、§101.4、§101.5。
- **PR #46 のレビューを受けた仕様の補足:** 既知のkeyのcache期限（10分）と単調時計（`SPEC-150` `REL-AUTH-002`、`SPEC-180` `INF-HLT-005`）、guard判定のClass ID（`SPEC-160` §24.1。Actorの記録は第8回レビューで修正）、`auth_form_proxy` の全ての早期拒否での接続切断（`SEC-ABU-031`）を明確にした。**本書側反映:** `SEC-ABU-031`。
- **PR #41 第6回レビューによる追加（テストの期待値）:** 「存在する/しないresourceで同一結果」は、counter履歴が異なる場合に成り立たず、また段階3の後に `404` になる場合を扱えなかった。認可失敗は未記録、段階3の後の `404` / `409` は記録済み、同一履歴のkey間の比較を、別々に検証する（`SPEC-170` `TST-RLM-004`）。**本書側反映:** `SEC-ABU-029`。
- 影響を受ける可能性がある仕様書: SPEC-110, SPEC-150, SPEC-170, SPEC-180

### 101.6 UCR-180-002 — INCORPORATED

`SPEC-180` が起票した一覧cursorの署名鍵の要求（`UCR-180-002`、`SPEC-180` §81）のうち、本書が所有する部分を本改訂（v2.5.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-180 v2.5.0` §28.3、`SPEC-140 v2.5.0`）
- **本書側反映:** §44（List cursor HMAC keyの行）、§45、§85。§46のrotation baselineは変更しない（graceを明示しないため、既定どおりprevious keyを受け付けない）。
- **残作業:** なし。

### 101.7 UCR-140-004 — INCORPORATED

QR keyring（`packages/security`）の実装計画で、§55 のAADのbyte列が一意に定まらないことが分かった。本改訂（v2.5.2）で次の要求を本文へ取り込んだ。現在の契約は本文を正とし、以下の記録を別の契約として実装しない。本要求は本書自身を対象とし、他仕様書への新規Upstream Change Requestではない。

- **Status:** `INCORPORATED`（`SPEC-140 v2.5.2` §55）
- 対象: SPEC-140 §55（Protected token materialのAAD）
- 現在の仕様（改訂前）: §55 はAADを `r39x1|<ENTRY|KARAOKE>|<ticket_internal_id>|<protection_key_version>` と書くだけで、AADの文字コード、`<ticket_internal_id>` と `<protection_key_version>` の数値の表記（基数、符号、先頭の0）、`<ticket_internal_id>` がどのrowのIDかを定めていなかった。
- 要求する変更: AADはUTF-8のbyte列とする。`<ticket_internal_id>` は対象Ticket（purposeが `ENTRY` ならEntry Ticket、`KARAOKE` ならKaraoke Ticket）の内部bigint IDの10進表記（符号なし、先頭の0なし、1以上）とする。`<protection_key_version>` も同じ10進表記の整数（1以上）とする。どちらの数値要素もASCII数字だけで書き、全体が `[1-9][0-9]*` に一致する（PR #106 のレビューによる追加。全角数字等のlocale依存の表記を排除する）。`ENTRY` / `KARAOKE` は大文字のまま、区切りは `|` とする。
- 理由: AADのbyte列が実装ごとに変わると（例: 10進と16進、先頭の0の有無、文字コードの違い）、保存済みの `protected_token_material` をAAD verificationで復号できなくなる。最初の `app.qr_tokens` rowを保存する実装より前に、byte列を一意にする必要がある。
- 変更しない場合の影響: 暗号化した実装と異なる表記で復号する実装・version・key rotationのbatchが、正当なrowをAEAD authentication failureとして扱い、`SEC-QR-006` によりQR display / rotationがFail Closedになる。`SEC-QR-010` によりaffected TicketがConsistency Review対象になり、正規のCustomerがQRを表示できなくなる。
- 影響を受ける可能性がある仕様書: SPEC-100 §25, SPEC-150 REL-TQR-006, SPEC-170 §35
- **本書側反映:** §55（AADの表記）、§102 項目29。新しいState、API、Database column、Rule IDは追加しない。
- **残作業:** なし。`SPEC-100` §25 は `entry_ticket_id` / `karaoke_ticket_id` を `bigint`、`protection_key_version` を `integer NOT NULL CHECK > 0` と定め、envelope detailを本書へ委譲しており、変更を要しない。`SPEC-150` `REL-TQR-006` のrewrapは本書 §55 のAADで再暗号化するだけであり、変更を要しない。`SPEC-170` §35 のcrypto authentication failure等の必須Caseは本書の表記で検証でき、変更を要しない。

### 101.8 UCR-110-016 — INCORPORATED

`SPEC-110` が起票した単品Entryの購入開始の不成立の応答（`UCR-110-016`、`SPEC-110` §66）のうち、本書が所有する部分を本改訂（v2.6.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-110 v2.16.0` `API-PUR-ENTRY-001`、`SPEC-140 v2.6.0`）
- **本書側反映:** `SEC-ABU-029`「購入開始の事前確認」(2)。Transactionが返す権威的な不成立の応答を、`409 STATE_CONFLICT`（`item_failures`）に固定せず、各Operationの定めへ委ねた。応答は事前確認ではなくTransactionの結果で決まり、replay・既存の結果への収束が不成立の応答より先であることを明記した。段階3の評価位置・記録の規則と、(1)・(3)〜(5) は変更しない。新しいState、API、Database column、Rule IDは追加しない。
- **残作業:** なし。

### 101.9 UCR-180-008 — INCORPORATED

`SPEC-180` が起票したStripe receipt host allowlistの設定の要求（`UCR-180-008`、`SPEC-180` §81）のうち、本書が所有する部分を本改訂（v2.7.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-180 v2.10.0` §30.1 `INF-PRV-004`、`SPEC-140 v2.7.0`）
- **本書側反映:** §52 `SEC-PAY-017` に照合の手順（解析前の文字の検査、base URLなしの解析、port、hostの完全一致、空集合の扱い）と `SPEC-180` への参照を加えた。既定の `:443` 以外の明示portと、空白・`\` を含む文字列を不一致とする点で、改訂前より許可の範囲が狭い（`:443` の明示は許可する。Pull Request #148 のレビューを受けて、手順と本記録の記述を揃えた）。§96 項目8。`SEC-PAY-018` は変更しない。
- **残作業:** 実装は `SPEC-180` `UCR-180-008` の残作業のとおり。

### 101.10 UCR-030-006 — INCORPORATED

`SPEC-030` が起票した金額の上限（`UCR-030-006`、`SPEC-030` §28 `BR-SAL-011`）のうち、本書が所有する部分を本改訂（v2.8.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-030 v2.7.0`、`SPEC-110 v2.22.0` §28、`SPEC-140 v2.8.0`。Pull Request #154 のレビューを受けたプロジェクト所有者の決定、2026-12-12）
- **本書側反映:** `SEC-ABU-029`「購入開始の事前確認」(1)・(2)、§99 項目18。全対象が購入可能でも、事前確認で読んだ現在の単価と要求数量から求めた合計が金額の上限を超える要求は、段階3を評価も記録もしない。応答（`422 DOMAIN_RULE_VIOLATION`）は事前確認ではなくTransactionの判定で決まり、replay・既存の結果への収束の規則は変えない。事前確認とTransactionの間に価格が変わった場合は (4) のとおりとする。rate limitのclass・ruleの値・counter keyは変えない。
- **残作業:** 実装は、購入開始で合計を検証する後続のPull Requestで行う（`SPEC-030` `UCR-030-006` の残作業(4)）。

### 101.11 UCR-140-005 — INCORPORATED

Stripe Webhookの受信の実装計画（PR-L1-4a）で、署名検証の成功の後の拒否の扱いが仕様間で食い違うことが分かった。本改訂（v2.9.0）と `SPEC-110 v2.23.0`、`SPEC-070 v2.5.0`、`SPEC-160 v2.12.0`、`SPEC-170 v2.16.0` で次の要求を本文へ取り込んだ。現在の契約は本文を正とし、以下の記録を別の契約として実装しない。

- **Status:** `INCORPORATED`（`SPEC-140 v2.9.0` §50・§96、`SPEC-110 v2.23.0` §32、`SPEC-070 v2.5.0` §17.1・§19・`PAY-WHK-015`、`SPEC-160 v2.12.0` `OBS-SEC-012`。プロジェクト所有者の決定、2026-12-12）
- 対象: SPEC-140 §50（`SEC-PAY-011`、`SEC-PAY-012`）、§96。SPEC-110 §32。SPEC-070 §17.1 手順3、§19 の2、`PAY-WHK-015`、§54。SPEC-160 §22.2（`webhook_signature` の行、`OBS-SEC-012`）、§59 項目73。
- 現在の仕様（改訂前）: `SPEC-160` `OBS-SEC-012` は、`livemode` の不一致、JSONとして読めないpayload、provider eventの形を満たさないEventを拒否（`result=REJECTED`）として記録すると定めるが、その応答（HTTP status、`SPEC-110` のerror code）は定めないとしていた。`SPEC-110` §32 にもこれらの応答がなかった。一方、本書 `SEC-PAY-011` は「signatureがvalidでもEventがEnvironmentと一致しない場合はReview boundaryへ送る」とし、`SPEC-070` `PAY-WHK-015` もenvironmentの不一致を `REVIEW_REQUIRED` / Consistency Review Caseとしていた。拒否（Receiptなし）とReview（Receiptを作りCaseを開く）が食い違っていた。`SEC-PAY-012` は `livemode` の照合をProductionに限って書き、`SPEC-070` §19 の2 は全環境で「当該システム環境のStripe設定と一致」を求めていた。
- 要求する変更（決定）: 署名検証の成功の後に、payloadをJSONとして読めない、provider eventの形を満たさない、`livemode` が当該環境のStripe modeと一致しないEventは、いずれも署名検証の失敗と同じ `400 WEBHOOK_SIGNATURE_INVALID` とし、Webhook Receiptを作らず、Business Databaseを読み書きしない（`SPEC-110` §32 手順5）。`SEC-PAY-011` と `PAY-WHK-015` のReview boundaryから `livemode`（environment）の不一致を外す（Payment Bindingの解決不能、amount / currencyの不一致、unexpected stateはReviewのまま）。`livemode` の照合は全環境で当該環境のStripe modeを基準とする。`OBS-SEC-012` の応答の参照先を `SPEC-110` §32 とする。
- 理由: JSONとして読めないEventと形を満たさないEventはverified Event ID（`SEC-PAY-008`）を得られないので、Receiptを作れない。`livemode` の不一致は、環境ごとに別のStripe accountと別のwebhook秘密を使う構成（`SPEC-180` §8.1、`INF-ENV-002`）では秘密の取り違えでしか起きない構成の事故であり、`SPEC-160` も運用者の対応を要する `ERROR` の拒否として扱っている。Reviewにすると、取り違えのたびに本番にtest-modeのReceiptとCaseが残る。Stripeは2xx以外の応答を再送しうるので、400でも5xxでも、再送が来た場合に構成を直すまで同じ結果になる点は変わらない。
- 検討した別案: (1) JSONとして読めないEventを `400 MALFORMED_REQUEST`、形を満たさないEventを `400 VALIDATION_FAILED`、`livemode` の不一致を `400 WEBHOOK_SIGNATURE_INVALID` と分ける案。verifierの結果を3通りに分ける必要があり、Stripeに対する応答を分ける利点がないため採らなかった。(2) `livemode` の不一致はReceiptを `REVIEW_REQUIRED` で作り、Consistency Review Caseを開いて `200` とする案（改訂前の `SEC-PAY-011` の文言どおり）。取り違えのたびにCaseとReceiptが増え、本番にtest-modeのReceiptが残るため採らなかった。
- 変更しない場合の影響: 署名検証の後の拒否の応答とReceiptの有無を仕様から決められず、Webhookの受信の実装とテストが期待値を導けない。
- 影響を受ける可能性がある仕様書: SPEC-110、SPEC-070、SPEC-160、SPEC-170（いずれも変更した）。SPEC-150（`REL-WHK-001` の署名検証の失敗と同じ扱いになる。変更不要）、SPEC-180（`INF-PRV-001` は本書のlivemode checkを維持するとするだけ。変更不要）、SPEC-200（`ACC-SEC-008` 等の汎用の基準に含まれる。変更不要）。
- **本書側反映:** `SEC-PAY-011`、`SEC-PAY-012`、§96 項目9、§102 項目29。新しいState、API、Database column、error codeは追加しない。
- **残作業:** 実装（intake の分岐、verifierの拒否の応答）とそのTestは PR-L1-4a で行う。

### 101.12 UCR-180-009 — INCORPORATED

`SPEC-180` が起票したStripe webhook signing secretの変数の要求（`UCR-180-009`、`SPEC-180` §81）のうち、本書が所有する部分を本改訂（v2.9.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-180 v2.11.0` §30.2 `INF-PRV-005`、`SPEC-140 v2.9.0`）
- **本書側反映:** §46.1（Stripeの変数、internal metadataの置き場所、24時間の守り方）、§85。§46 のrotation baseline、`SEC-KEY-006`・`SEC-KEY-007` の文は変更しない。
- **残作業:** 実装は `SPEC-180` `UCR-180-009` の残作業のとおり。

### 101.13 UCR-070-003 — INCORPORATED

`SPEC-070` が起票したStripe accountの扱い（`UCR-070-003`、`SPEC-070` §55）のうち、本書が所有する部分を本改訂（v2.9.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-070 v2.5.0` §8、`SPEC-140 v2.9.0`）
- **本書側反映:** `SEC-PAY-011`、`SEC-PAY-012`、§96 項目9（トップレベルの `account` が欠落・nullのいずれでもないEventの拒否）。
- **残作業:** 実装は `SPEC-070` `UCR-070-003` の残作業のとおり。

### 101.14 UCR-120-001 — INCORPORATED

`SPEC-120` が起票したEmail Providerの変更（ResendからZoho ZeptoMailへ。`UCR-120-001`、`SPEC-120` §61）のうち、本書が所有する部分を本改訂（v2.10.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-120 v3.0.0`、`SPEC-140 v2.10.0`）
- **本書側反映:** §1、§2、§3、§4、§5、§7、§7.1、§31、§33、§44、§45、Part XII（見出し、§62 `SEC-EML-005`、§64 `SEC-EML-012〜014`・`SEC-EML-019`、§65 `SEC-EML-016〜017`）、§68の表の説明列、§80、§84、§85、§86、§94、§98 項目6・7・10、§102。Send Mail tokenのreaderをEmail workerだけにした（Provider Result Lookupは使わないため、そのcredentialを定義しない。`SPEC-120` §28.3、G-d10。利用者の決定、2026-12-21）。Webhookの署名を `producer-signature`（HMAC-SHA256）にし、`ts` がMACに含まれないためdedupeを必須とし、`mailagent_key` の照合（`SEC-EML-019`）を加えた。Rate Limitのclass ID `resend_webhook` と値は変えない（歴史的な識別子と注記した）。版はMINORとした（`SPEC-000` §7.2。利用者の決定、2026-12-09）。
- **追記（G-d10。利用者の決定、2026-12-21）:** ZeptoMailのProvider Result Lookup（Email Logs API）は使わないため、§44の表からそのcredentialの行を除き、`SEC-EML-005` からそのreaderの記述を除いた（`SPEC-120` §28.3、`OPEN-MAIL-6`）。
- **追記（PR #166 のレビューによるspikeの記録の訂正、利用者の決定、2026-12-22）:** §64 `SEC-EML-013` の再配信の記述を、S-5で観測した範囲（`404`・`503` の応答、+70分までの3回）に改めた。toleranceは変えない。
- **追記（PR #165 のレビュー、2026-12-23）:** `SEC-EML-019` に、`mailagent_key` 不一致のreceiptを `AGENT_MISMATCH` とし、照合に使う値を残さず、Administratorの照合でも根拠にしないことを加えた（`SPEC-120` `EML-WHK-002`）。
- **追記（PR #165 のレビュー、2026-12-22）:** §46.1 と `SEC-EML-012` で、ZeptoMailの併用の24時間を `SPEC-180` §29 の手順4（Agentの鍵の変更）から数えるとした。手順2〜4の間はAgentがoldで署名しているため併用に数えず、手順4から24時間を過ぎたoldの署名は `SEC-EML-013` のtoleranceで拒否される。最大24時間と、鍵を変えてから24時間はoldを削除しないこと（G-d9）が両立しなかったためである。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-22）:** `SPEC-120` がWebhookのreceiptをeventごとにしたため、§64 `SEC-EML-014` のdedupeのUNIQUEを `(provider_event_key, event_index)` にした（`SPEC-120` §28.1、§41）。
- **追記（G-d9。利用者の決定、2026-12-21）:** S-5で、ZeptoMailの再配信は最初の配信の `ts` と署名のまま届くと分かったため、§64 `SEC-EML-013` のtoleranceを過去24時間・未来300秒にし、§98 項目6を合わせた。
- **残作業:** 署名の入力とkeyの変換はS-0で確認した（テスト配信と実際の送信。`SPEC-120` §28）。鍵の入れ替えの挙動はS-6で確認した（変えた後の新しい配信はnew key、変える前に失敗した配信の再配信はold keyの署名のまま届く）。`x-trans-secret`・`subscription-key` headerの値の性質は `SPEC-120` `OPEN-MAIL-5` で確定する。実装はL3-1a・L3-2で行う。

### 101.15 UCR-150-012 — INCORPORATED

`SPEC-150` が起票したWebhookで確定しない支払の扱い（`UCR-150-012`、`SPEC-150` §67）のうち、本書が所有する部分を本改訂（v2.11.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-150 v3.3.0` `REL-WHK-010`、`SPEC-140 v2.11.0`）
- **本書側反映:** `SEC-PAY-011`（Payment Bindingへ解決できない `checkout.session.expired` をReview boundaryへ送らず、Receiptを `IGNORED` とする例外。Pull Request #221 のレビューを受けてプロジェクト所有者が決定した）。
- **残作業:** 実装は PR-L1-4c（`SPEC-110` `API-WHK-001`）で行う。

### 101.16 UCR-110-035 — INCORPORATED

`SPEC-110` が起票したEntry QRの表示と初回発行（`UCR-110-035`、`SPEC-110` §66）のうち、本書が所有する部分を本改訂（v2.12.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-110 v2.46.0` §33、`SPEC-140 v2.12.0`。プロジェクト所有者の決定、2026-12-31）
- **本書側反映:** §35 `SEC-API-021`（`GET` / `HEAD` でDomain mutationを実行しない規則に、`API-TKT-003` の初回発行と、復元できないTokenのCaseの記録だけを例外として加えた）。`API-KRK-SELF-003` の初回発行は本UCRの範囲外で、未定として残した。QRの暗号・鍵・cache headerの規則（§53〜§57、`SEC-WEB-009`）は変えない。
- **残作業:** 実装は PR-L1-5c（`SPEC-110` `API-TKT-003`）で行う。

### 101.17 UCR-150-013 — INCORPORATED

`SPEC-150` が起票したRefund Recordに対応しない `refund.*` のEventの扱い（`UCR-150-013`、`SPEC-150` §67）のうち、本書が所有する部分を本改訂（v2.13.0）で反映した。現在の契約は本文を正とする。

- **Status:** `INCORPORATED`（`SPEC-150 v3.6.0` `REL-WHK-011`、`SPEC-140 v2.13.0`。プロジェクト所有者の決定、2027-01-01）
- **本書側反映:** §50 `SEC-PAY-011`（Refund Recordに対応しないEventをReview boundaryへ送る）。PaymentIntent・Charge・metadataからOrderを引かないことは `SEC-PAY-010` のとおりで、変えない。
- **残作業:** 実装は PR-L1-4c-3（`SPEC-110` `API-WHK-001`）で行う。

---

# Part XXII — Final Invariants

## 102. Security final checklist

本仕様の完成実装は次をすべて満たさなければならない。

1. System Boundaryを変更しない。
2. Browser / React SPAからBusiness Databaseを直接更新しない。
3. Neon AuthがIdentityのSystem of Recordである。
4. Business DatabaseがOrder / Ticket / Reservation / Goods / Check-in / Notification RequestのSystem of Recordである。
5. CustomerをOperational Role化しない。
6. Administratorをgeneric superuser化しない。
7. AdministratorがSTAFFを自動継承しない。
8. Client role / owner / price / payment resultをAuthorityにしない。
9. Public Referenceをcredentialにしない。
10. Session / Secret / raw QR tokenをClient-readable persistent storageへ置かない。
11. Stripe card dataを保存しない。
12. Stripe / ZeptoMail webhook signatureをraw bodyで検証する。
13. Provider result unknownを成功扱いしない。
14. CORS wildcard credential policyを使用しない。
15. state-changing Browser requestにCSRF controlがある。
16. CSP / escapingでstored / reflected XSSを防ぐ。
17. Public Contentへraw HTML capabilityを追加しない。
18. DB runtime / migration principalを分離する。
19. Browser / Data API向けの実在roleとPUBLICからBusiness Schema / Auth Directoryを閉じる。
20. raw SQLをparameterized / allowlistedにする。
21. Secretをenvironment分離しroutine / incident rotation可能にする。
22. QR tokenをHMAC lookup + AES-GCM protected materialで守る。
23. Staff PIIを最小化する。
24. High-risk Admin actionをcurrent Authorization + Business Rule + idempotencyで守る。
25. error / logへstack / SQL / Internal ID / Secret / raw QR / full Emailを出さない。
26. rate limit failureでDomain stateを変更しない。
27. Security controlを安全に評価できない場合はFail Closedとする。
28. Security failureで確定済みBusiness Dataを削除しない。
29. `UCR-130-001〜004/006`、`UCR-150-001〜002`（SPEC-130該当範囲）、および `UCR-170-001` はCanonical化済みとして扱う。`UCR-140-002`、`UCR-140-003`、`UCR-140-004` および `UCR-140-005` もCanonical化済みである。`UCR-130-005` のみ未反映として扱う。
30. `INV-010-01〜10` を維持する。
