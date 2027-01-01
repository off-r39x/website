---
spec_id: SPEC-110
title: API Specification
version: 2.49.0
status: provisional
depends_on:
  - SPEC-000
  - SPEC-010
  - SPEC-020
  - SPEC-030
  - SPEC-040
  - SPEC-050
  - SPEC-060
  - SPEC-070
  - SPEC-080
  - SPEC-090
  - SPEC-100
related_specs:
  - SPEC-120
  - SPEC-130
  - SPEC-140
  - SPEC-150
  - SPEC-160
  - SPEC-170
  - SPEC-180
  - SPEC-200
---

# 110 API Specification

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるHono API contractとserver operation boundaryを定義する。

本書は、`SPEC-010` で固定された **React SPA / Cloudflare Pages → Hono / Railway → Neon PostgreSQL** のBusiness operation経路、Hono RPC、Zod、Neon Auth、Stripe Checkout / Webhook、Drizzle ORM / `pg` を維持し、`SPEC-020`〜`SPEC-100` が定義したRequirement、Domain State、User Flow、Page、Authentication / Authorization、Payment、Ticket / QR / Check-in、Karaoke、Database physical invariantをHTTP / RPC contractへ具体化するCanonical Ownerである。

本書は次をCanonicalに定義する。

- API base path / versioning / route namespace
- Hono route organization / RPC export boundary
- request / response / error schema
- Zod runtime validation
- Authentication / Authorization middleware ordering
- owner-safe lookup
- Public Reference wire semantics
- purchase start / checkout / order status
- Stripe Webhook raw-body processing
- Ticket / QR / Check-in operation
- Karaoke / Goods operation
- Administrator / Staff server operation
- transport idempotencyとDomain idempotencyの境界
- DB transaction / row lock / constraint利用方法
- HTTP status / retryability / consistency review representation
- Page / Flow / Requirement / Rule / DBへのTraceability

本書は上流State、Business Rule、期限、QR Payload、Capability、DB physical constraintを変更しない。

---

## 2. 適用範囲

対象はRailway上のHono APIである。Browser / React SPAはBusiness Databaseを直接更新せず、業務更新は本APIへ集約する。

本書は次を含む。

- Public read API
- authenticated principal / Business Profile API
- owner向けOrder / Ticket / Reservation / Goods API
- Entry / Karaoke / Goods purchase start
- Checkout activation / resume
- pre-payment cancel
- Stripe Webhook
- Staff Entry / Karaoke Check-in
- Staff Goods Handoff target preview / completion
- Administrator read / manage API
- Entry Ticket Offering / Karaoke Sales Configurationの販売条件管理
- Administrator Goods Handoff read / explicit completion command
- Administrator authoritative read（Order / Entry Ticket / Karaoke Slot / Exclusive Scope / Reservation / Goods / Goods Handoff / Role Assignment / Consistency Review / Event / FAQ / Announcement）
- Administrator operation-specific manual recovery command
- Refund / QR token rotation / consistency review等、上流で既に要求済みのoperation boundary

CORS、CSRF、CSP、rate limit、secret rotationの最終Control値は `SPEC-140`、retry回数 / backoff / Recovery Runbookは `SPEC-150`、Audit event schemaは `SPEC-160` がCanonical Ownerである。

---

## 3. 依存仕様

本書はFrontmatter記載の `SPEC-000`〜`SPEC-100` を直接依存とし、`SPEC-130` / `SPEC-150` を強く関連する仕様として参照する。API contractはSystem Boundary、Requirement、Domain State、User Flow、Page、Auth、Payment、QR、Karaoke、DB transactionを同一server operationへ接続するCanonical Ownerであり、Administrator販売条件管理、Goods Handoff、authoritative read、manual recoveryのbusiness semanticsは `SPEC-130` / `SPEC-150` がCanonicalに所有する。`SPEC-130` / `SPEC-150` はAPI contractのCanonical Ownerとして本書を参照し、本書はそれらのbusiness semantics、Domain State、Transition、Capabilityを変更しない（相互関係は循環依存ではなく、business semantics ownerとAPI contract ownerの分離として扱う）。

`SPEC-130` がCanonicalに所有するAdministrator / Staff operation semantics、`SPEC-150` がCanonicalに所有するManual Recovery RunbookのPrecondition / Allowed action / Forbidden actionを、本書はHTTP / RPC contractへ写像する。本書はそれらのbusiness semantics、Domain State、Transition、Capabilityを変更しない。

上流矛盾は確認されなかった。既知のUCRが要求するAPI contractは、本改訂でAPI Canonical Ownerの範囲においてcanonical化した（§66参照）。

---

## 4. Canonical API Terms

| Term | 意味 |
|---|---|
| API Resource | HTTP / Hono RPC上で公開する論理resource。DB table名とは独立 |
| Operation ID | API operationを一意に識別する永続名 |
| Public Reference | Browser / APIに出すUUID。Internal IDではなくAuthorization credentialでもない |
| Principal | Server-side verified Auth Subject、必要なBusiness Profile、Role Assignmentから構成する認可主体 |
| Owner-safe Lookup | Public Referenceとverified Profile relationを同じquery条件または同一transaction内で検証するlookup |
| Transport Idempotency Key | HTTP retryを相関するClient supplied key。Domain Business Causeの代替ではない |
| Business Cause | 上流で定義済みの重複Domain effect防止原因 |
| Conflict Loser | 正常な並行競合でDomain effectを得なかったrequest |
| Consistency Review | 通常成功・通常競合へ安全に分類できない不整合 |
| Temporary Failure | retryにより解消し得るAuth / DB / Stripe / API依存障害 |

---

# Part I — API Base Design

## 5. API base path / versioning

Canonical base pathは次とする。

```text
/api/v1
```

- Major contract break時だけ `/api/v2` を追加する。
- additive field追加は同一major versionで許可する。
-既存fieldの意味変更、required field削除、State rename、error code意味変更を同一majorで行わない。
- Hono RPCのTypeScript型versionとHTTP path major versionを一致させる。

**API-BASE-001:** Browser routeとAPI routeを同一体系とみなさない。

## 6. Namespace

```text
/api/v1/public/*
/api/v1/self/*
/api/v1/staff/*
/api/v1/admin/*
/api/v1/webhooks/stripe
```

意味:

- `public`: Authentication不要。公開可能DataだけをServer-side filter。
- `self`: Email verified authenticated principalを基本とし、owner relationを強制。
- `staff`: active `STAFF` Role + operation-specific Capability。
- `admin`: active `ADMINISTRATOR` Role + operation-specific Capability。
- `webhooks`: provider authentication専用。Neon Authを要求しない。

`/webhooks/stripe` は通常RPC client exportから除外する。

## 7. REST naming / HTTP method

- resource名は複数形・lowercase・kebab-case path segmentを使用する。
- read: `GET`
- create / command: `POST`
- partial mutable configuration: `PATCH`
- Business historyへの`DELETE`は提供しない。
- State transitionは意味を明示するcommand subresourceを使用する。

例:

```text
POST /self/purchases/entry
POST /self/orders/{order_ref}/checkout
POST /self/orders/{order_ref}/cancel
POST /staff/check-ins/entry
POST /admin/karaoke/slots/{slot_ref}/stop-sales
```

## 8. JSON field naming / nullability

JSON field名は `snake_case` とする。

- optional field: payloadに存在しなくてよい。
- nullable field: `null` を明示的に許可する。
- schema上optionalとnullableを混同しない。
- responseで未取得を `null` へ偽装しない。

## 9. Public Reference wire format

Public Referenceの形式は §17 のcanonical UUID（16進数字の小文字36文字、version桁 `1`〜`8`、variant桁 `8`／`9`／`a`／`b`。nil UUIDとmax UUIDを含まない）とする（`UCR-110-014`）。

- **応答:** HTTP / RPC responseのPublic Referenceは常にcanonical UUIDで返す。
- **request:** path、query、JSON bodyのPublic Referenceは、ASCII英字 `A`〜`F` の大文字・小文字を区別せずに受け付ける。小文字へ正規化した値がcanonical UUIDであれば、以降の照会・重複判定・counter key（`SPEC-140` `SEC-ABU-015`）・request digest（§18）には正規化した値を使う。canonical UUIDでない値（nil UUID、max UUID、範囲外のversion桁・variant桁、長さ・区切りの違い、前後の空白・括弧・URN prefixを含む値）は、各Operationが定める `400 VALIDATION_FAILED` とし、存在確認をしない。§17 の「大文字を含む値は正規化しない」は `X-Request-Id` の規則であり、Public Referenceには適用しない。

Zod:

```ts
const canonicalUuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

// request: ASCIIの16進数字とhyphenだけの36文字を小文字にしてから同じ検証をする
const publicRefInput = z
  .string()
  .regex(/^[0-9A-Fa-f-]{36}$/)
  .transform((value) => value.toLowerCase())
  .pipe(canonicalUuid);
```

`z.string().uuid()`（`z.uuid()`）は使わない。nil UUID・max UUIDと大文字を含むUUIDを受け付け、canonical UUIDと一致しないためである。

Internal `bigint` PKはHTTP / RPC responseへ出さない。

## 10. Time / date wire format

Absolute timestamp:

```text
YYYY-MM-DDTHH:mm:ss.sssZ
```

- UTC `Z` 形式をcanonical responseとする。
- requestでoffset付きISO 8601を許可するoperationでも、serverでinstantへ正規化する。
- responseの絶対時刻は、DBの値（microsecond）をmillisecondへ切り捨てて表す。四捨五入しない。
- Bodyに `expected_updated_at`（楽観的な前提条件）を定めるoperationは、その値を本節のcanonical形式（`YYYY-MM-DDTHH:mm:ss.sssZ`。小数部はちょうど3桁、末尾は `Z`）だけで受け、それ以外（offset付き、小数部の桁数が3でない値を含む）は `400 VALIDATION_FAILED` とする。各operationの「optional datetime」などの記述も、この形式を指す。対象の行の `updated_at` をmillisecondへ切り捨てた値と要求の値が一致するときに前提を満たすとし、一致しなければ各operationの定めのとおり `409 STATE_CONFLICT` とする。Clientは受け取った `updated_at` をそのまま送る。その表の行の `updated_at` は、そのoperationに限らず更新のたびに、millisecondの表記でも前値より必ず進む（`SPEC-100` `DB-TIM-004`、`UCR-100-007`）。

Date-only:

```text
YYYY-MM-DD
```

Karaoke業務日解釈は `Asia/Tokyo`。

## 11. Money wire representation

DB `bigint` amountは**decimal string**で返す。

```json
{
  "amount": "3500",
  "currency": "JPY"
}
```

Zod:

```ts
z.object({
  amount: z.string().regex(/^(0|[1-9][0-9]*)$/),
  currency: z.string().regex(/^[A-Z]{3}$/)
})
```

理由はJavaScript JSON numberのsafe integer範囲へBusiness amountを依存させないためである。Clientからpurchase amount / currencyは受け取らない。

## 12. Pagination / sort / filtering

Owner / Admin listはcursor paginationを使用する。

Query:

```text
limit=1..100   default 30
cursor=<opaque base64url cursor>
```

Cursorはsort key + Public Referenceをserver-signed / opaqueにencodeし、Internal IDを露出しない。

Canonical sort:

- Owner Order / Karaoke Reservation / Goods Order Item list: `created_at DESC, public_ref DESC`
- Owner Entry Ticket list / Admin Entry Ticket list: `issued_at DESC, public_ref DESC`（`app.entry_tickets.issued_at`）
- Announcement: `published_at DESC, public_ref DESC`
- Karaoke Slot schedule: `usage_start ASC, public_ref ASC`
- Admin review queue: `opened_at ASC, public_ref ASC`

各Admin listのcomplete canonical sort tupleは §48.3 をCanonicalとし、本節とは矛盾しない。Sort modeを持つlistは §48.3 のallowlist modeだけを使用する。

filterはallowlist query parameterだけを受け、任意column名、raw SQL、client sort expressionは受けない。

**API-QRY-001:** 各Admin listのquery parameterは §48.3 のZod schemaで固定する。未知query parameterは`400 VALIDATION_FAILED`とし、無視しない。

**API-QRY-002:** sortはoperationごとのcanonical sortだけを使用し、Clientから任意sort key / directionを受けない。

**API-QRY-003:** Clientは全件取得してBrowser側でfilterしてはならない。Filter / Paginationはserver-side queryとして実行する。

**API-QRY-004:** `cursor`はopaqueとして扱い、Filter変更時はcursorを破棄して先頭pageを再取得する。offset paginationは提供しない。

**API-QRY-005:** cursorは `SPEC-180` §28.3 の `LIST_CURSOR_HMAC_KEY` によるHMAC-SHA-256で署名し、署名に使った鍵のversion（`LIST_CURSOR_HMAC_KEY_VERSION`）を含める。署名は、少なくともOperation ID、sort mode（§48.3でmodeを持つlist）、正規化したfilterの値に結び付け、`limit` には結び付けない。cursorはInternal IDと鍵を含まない。cursorに含めるPublic Referenceは §9 のcanonical UUIDとし、canonical UUIDでない参照を含むcursorを発行しない（`UCR-110-014`）。Serverは次のいずれかに当たるcursorを `400 VALIDATION_FAILED`（`details: null`）とし、cursorを無視して先頭pageを返すことはしない。

- 形式または長さが不正（§48.3 `pageQuery` の1〜512文字を外れる場合、署名が一致しても含まれるPublic Referenceが §9 のcanonical UUIDでない場合を含む）
- 署名が一致しない（発行時とOperation ID、sort mode、filterの値のいずれかが異なる場合を含む）
- 鍵versionが現在の `LIST_CURSOR_HMAC_KEY_VERSION` と異なる（旧versionのcursorを受け付けない。`SPEC-180` §28.3 のrotationにgraceはない）

Clientは `400` を受けたらcursorを破棄し、先頭pageから取り直す（`API-QRY-004`）。

Response:

```json
{
  "items": [],
  "page": {
    "next_cursor": null,
    "has_more": false
  }
}
```

## 13. Request size boundary

通常JSON request bodyは **64 KiB** を上限とする。

- QR scan bodyは4 KiB以下。
- webhookはStripe raw bodyとして **1 MiB** を上限とする。
- 超過は `413 PAYLOAD_TOO_LARGE`。
- file upload APIは本仕様に定義しない。

## 13.1 JSON body encoding

canonical JSON Operation（`Content-Type: application/json`。`charset` を付ける場合は `utf-8` だけ）のrequest bodyは、次に従って文字列にしてからJSONとして解析する。

1. bodyのbyte列を、WHATWG EncodingのUTF-8 decoderをerror mode `fatal` で使ってdecodeする。UTF-8として正しくないbyte列（不正な先頭byte・後続byte、途中で切れた多byte文字、overlong表現、surrogateのUTF-8表現 `ED A0 80`〜`ED BF BF`、U+10FFFFを超える値）を1つでも含むbodyは `400 MALFORMED_REQUEST`（§21、`retryable: false`）とし、U+FFFD（置換文字）への置き換えや該当byteの除去で補正して受け付けない。
2. 先頭のBOM（`EF BB BF`）は1つだけ読み飛ばし、bodyの一部として扱わない（RFC 8259 §8.1 が受け手に許す扱い）。2つ目以降のBOMは、JSONの文字列の外に残る他のU+FEFFと同じく、JSONの空白ではないため `400 MALFORMED_REQUEST` になる。JSONの文字列の中のU+FEFF（`EF BB BF`）は通常の文字であり、本規則では拒否しない。値としての扱いは各Operationのfield規則に従う。
3. U+FFFDを正しくUTF-8で表したbyte列（`EF BF BD`）は正しいbyte列であり、本規則では拒否しない。値としての扱いは各Operationのfield規則に従う。
4. 本規則はJSONのescape（`\uXXXX`）を解く前のbyte列だけを対象とする。escapeで表したlone surrogate（`\uD800` など）の扱いは、各Operationのfield規則（例: `API-AUTH-004`、`SPEC-030` §9.2）に従い、本規則で変えない。
5. 判定の順序: §13 のsize上限（`413`）、Content-Type（`415 UNSUPPORTED_MEDIA_TYPE`）、本規則とJSONの構文・重複したkey（`400 MALFORMED_REQUEST`）、bodyのZod検証（`400 VALIDATION_FAILED`）の順とする。認証・認可や §24.1 の段階3との前後は、各規定（§18 `API-IDM-011` の4、§46.1 の1など）のままとする。本規則で拒否した要求は、Domain state、Transport Idempotencyの記録（§18.1）、Auditを変えない。
6. 対象外: Stripe Webhook（§32 `API-WHK-001`。raw bodyのbyte列で署名を検証する）、`SPEC-120` のEmail Provider Webhook、Neon Authへのproxy（`/auth/*`）は、それぞれの規定に従う。

---

# Part II — Hono RPC / Zod Organization

## 14. Route module organization

推奨かつCanonicalなsource organization:

```text
src/api/
  app.ts
  rpc.ts
  middleware/
    request-context.ts
    auth.ts
    principal.ts
    capability.ts
    idempotency.ts
  schemas/
    common.ts
    errors.ts
    public.ts
    profile.ts
    orders.ts
    tickets.ts
    karaoke.ts
    goods.ts
    staff.ts
    admin.ts
  routes/
    public.ts
    self-profile.ts
    self-orders.ts
    self-tickets.ts
    self-karaoke.ts
    self-goods.ts
    staff-checkin.ts
    staff-goods.ts
    admin-orders.ts
    admin-tickets.ts
    admin-karaoke.ts
    admin-sales.ts
    admin-goods.ts
    admin-handoffs.ts
    admin-content.ts
    admin-roles.ts
    admin-recovery.ts
  webhooks/
    stripe.ts
  services/
  repositories/
```

## 15. RPC export

`src/api/rpc.ts` は `/api/v1/public`, `/api/v1/self`, `/api/v1/staff`, `/api/v1/admin` のHono app typeをexportする。

Stripe Webhook routeはraw body preservationとprovider signature verificationが必要なため、通常Browser RPC client typeから除外する。

## 16. Zod runtime validation

全path params、query params、JSON body、主要success response、common error responseをZod schemaで定義する。

TypeScript compile-time typeだけでruntime validationを代替しない。

Discriminated unionを次に使用する。

- `OrderStatusResponse.state`
- `CheckInResponse.outcome`
- purchase / checkout resultの`result`
- public availabilityの`availability`
- common operation conflictの`code`

---

# Part III — Request Context / Error Contract

## 17. Request correlation ID

全requestに `request_id` を付与する。

- incoming `X-Request-Id` の値がcanonical UUIDなら、その値を `request_id` として採用する（`SPEC-160` §8 のWeb / API相関）。
- canonical UUIDは、RFC 9562のUUIDを16進数字の小文字で表した36文字の文字列（8-4-4-4-12）で、version桁が `1`〜`8`、variant桁が `8`、`9`、`a`、`b` のいずれかであるものとする。nil UUID（全桁 `0`）とmax UUID（全桁 `f`）は含まない。大文字を含む値は正規化せず、canonical UUIDとして扱わない。
- 欠落、空、canonical UUIDでない値（複数のheader値を連結した値、括弧・URN prefixなどを含む値、長さが異なる値を含む）は無効とし、server生成UUID（version 4）を使用する。無効な値をlog、response、Audit Eventへ記録しない。
- response header `X-Request-Id`、JSON errorの `request_id`、成功responseの `meta.request_id` を一致させる。
- `request_id` は相関専用である。同じ値を持つ複数のrequestも別のrequestとして処理し、Domain idempotency key、Transport Idempotency、rate limitの記録、Business Causeに使用しない（`SPEC-140` `SEC-API-023`、`SPEC-160` `OBS-COR-001`）。

## 18. Transport idempotency input

mutationのうちretryで二重side effectが問題となるoperationはHeaderを受ける。

```text
Idempotency-Key: <16..128 printable ASCII chars (0x20..0x7E)>
```

対象:

- purchase start
- checkout start / resume
- pre-payment cancel
- refund request
- refund result reconcile
- QR token rotation
- slot generation
- slot state/edit mutation
- goods handoff completion（Staff / Administrator「Administrative Handoff Completion」の双方）
- reservation cancellation（`API-ADM-KRK-007`）
- entry ticket offering / karaoke sales configuration / goods sales configuration mutation
- goods inventory adjustment
- public content create / update / publish / archive / restore-draft
- role assignment mutation
- checkout attempt result reconcile
- payment confirmation reconcile
- notification unknown result reconcile
- consistency review post-verification resolve

Check-inはHeaderを受けてもよいが、Ticket consume-onceがCanonical idempotencyでありHeaderを必須にしない。

**API-IDM-011:** `Idempotency-Key` を必須とするOperation（`API-IDM-003` と同じ集合。§18の対象一覧のOperationと、`SPEC-120 §36.1` の `API-ADM-EML-004`、`API-ADM-EML-005`。以下「対象Operation」）は、headerを次のとおり検証する。

1. 形式: 16文字以上128文字以下で、すべての文字が印字可能なASCII（0x20〜0x7E）であること。制御文字（0x00〜0x1F）、DEL（0x7F）、非ASCII（0x80以上。UTF-8の多byte文字を含む）を1文字でも含む値は形式に合わないものとする。
2. 検証する値: HTTPの構文解析（RFC 9110 §5.5 の前後の空白の除去を含む）を経てアプリケーションへ渡されたfield valueを、trim、大文字小文字の変換、その他の正規化をせずにそのまま検証する。この値は `API-IDM-005` のkey digestの入力と同じである。HTTP層で拒否されアプリケーションに届かないrequestは本規則の対象外とする。同名のheaderが複数ある場合は、それらを連結した1つのfield value（RFC 9110 §5.3）を1つの値として検証し、いずれか1つの値を選んで使わない。連結の区切りはHTTP実装の結合に従い、本書では固定しない。
3. 欠落・形式不正: headerが欠落している場合、または1の形式に合わない場合は `400 VALIDATION_FAILED`（`details: null`）を返す。Domain stateを変更せず、記録（§18.1）を作らない（`API-IDM-004` の「最初の業務commit前の拒否」に当たる）。新しいerror codeを追加しない。
4. 順序: 認証・認可（§24の手順2〜7）で失敗するrequestは、その失敗（`401`、`403`、self operationの `404` など）を本検証より先に返す。本検証と、認証・認可以外の検証（§13のrequest size上限、`415 UNSUPPORTED_MEDIA_TYPE`、`400 MALFORMED_REQUEST`、bodyのZod検証）および §24.1 の段階3（resource keyのrate limit）との前後は、本規則では定めない。これらと本検証の両方に当たるrequestは、そのいずれかの失敗を返す。どの順でもDomain stateと記録（§18.1）は変更しない。

Transport key replay時は、同じPrincipal + Operation ID + normalized request fingerprintに一致する場合だけ同じtransport resultを返してよい。異なるpayloadで同じkeyを再利用した場合は `409 IDEMPOTENCY_KEY_REUSED`。

**API-IDM-001:** Transport idempotency recordが失われても、Domain Business Cause / DB unique relationでcritical duplicateを防止できなければならない。

### 18.1 Replay record

Transport idempotencyのreplay記録（以下「記録」）は、業務DBの `app.idempotency_records`（`SPEC-100 §43.1`）だけに保存する。Redisその他のstore、各業務表の列には保存しない。記録は補助であり、重複防止のauthorityではない（`API-IDM-001`、`API-IDM-002`）。

**API-IDM-003:** 記録を作る対象は、§18の「対象」一覧のOperation、および `SPEC-120` が `Idempotency-Key` 必須と定めるOperation（`API-ADM-EML-004`、`API-ADM-EML-005`。`SPEC-120 §36.1`）のうち、`Idempotency-Key` を受けて処理するものとする。Check-inはHeaderを受けても記録を作らない（Ticket consume-onceがCanonicalである。`SPEC-150` `REL-RTY-013`）。Headerを必要としない参照Operation（bulk eligibilityなど）は記録を作らない（`SPEC-140` `SEC-API-029`）。

**API-IDM-004:** 記録は、そのOperationで業務更新を**最初にcommitするtransaction**の中で、`SPEC-100 §43.1` `DB-IDM-002` の位置にINSERTし、業務更新と同じcommitで確定する。外部呼出しの前に業務commitを持つOperation（購入開始、`API-CHK-001`、Refund requestなど）ではそのtransaction（transaction A）、外部のlookupを先に行うOperation（§48.5の照合Operationなど）ではlookup後の保存transactionとする。最初の業務commitの前に、取り消せない外部の効果を持つProvider操作を行うOperation（§30 `API-ORD-002` のActive Checkoutの失効）では、そのProvider操作の**前**に、記録だけを書く最小のtransaction（業務rowをlockしない）で記録を確定する。これにより、同じkeyの別の要求（別のOrderを含む）をProvider操作の前に `409 IDEMPOTENCY_KEY_REUSED` とし、同じkeyの同時要求をProvider操作の前に `API-IDM-009` で直列化する。外部呼出しの後のtransactionで重ねて書かない。業務更新を伴わずに成功する場合（§29手順3の既存の有効Checkoutの返却、§30の既に `CANCELED` のOrderの `200` など、既存結果を返すだけのNOOP）も、応答の前に、記録だけを書く最小のtransactionでkey・request digest・結果の参照を確定する。ただし、対象の行をlockしてNOOPを判定し、NOOPでもAuditを書くOperation（§46.1 の5・10。FAQ・Announcementの命令とPATCH、§46 `API-ADM-CNT-002` のEventのPATCH（`UCR-110-030`）、§47.1 のSponsor LogoのPATCH（`UCR-110-032`）、および §48.1 `API-ADM-ENT-SALES-003`（`UCR-110-028`））は、記録だけの最小のtransactionを置かず、判定したtransactionで記録とNOOPのAuditを書く。Auditの書込みが失敗した場合はそのtransaction全体をrollbackし、記録は残らない（同じkeyの再送は初回の要求として判定し直す）。記録だけを書く最小のtransactionと、前記の例外の判定したtransactionの失敗の応答は、下記のINSERTの失敗と同じとする。失敗がDB障害、またはretry上限を使い切ったretryable error（§50、§51）なら `503 DATABASE_TEMPORARY_FAILURE`、その他は §21・§50 に従う（例: Auditの書込みの権限の欠落のような恒久的な失敗は `500 INTERNAL_ERROR` とし、`503` にしない）。記録を書かないのは、最初の業務commitが成立していない場合に限る（lookupの結果が不明でmutationをしなかった場合、最初の業務commit前の失敗や拒否。成功したNOOPと区別する。前記のProvider操作の前の記録を除く）。最初の業務commitが成立した後に外部呼出し・後続transaction・応答が失敗しても（例: 購入開始のtransaction Aの後のStripe呼出し失敗による `424 STRIPE_TEMPORARY_FAILURE`）、commit済みの記録は保持し、同じkeyの再送は元の結果へ収束する（§29手順7）。INSERTが失敗した場合はそのtransaction全体をrollbackする。失敗がDB障害、またはretry上限を使い切ったretryable error（§50、§51）なら既存の `503 DATABASE_TEMPORARY_FAILURE`（§21）を返す。一意制約の競合（`23505`）は `API-IDM-009` と `DB-IDM-002` に従い、その他の制約違反は §50 に従う。新しいerror code・stateを追加しない。

**API-IDM-005:** 記録の一意キーは `(Principal の Business Profile, Operation ID, key digest)` とする。

- key digest: 受信した `Idempotency-Key` 値（trim・大文字小文字の変換などの正規化をしない）のSHA-256。raw keyを保存しない。
- request digest: Zod検証後のnormalized requestの、決定的なcanonical表現のSHA-256。path parameter、body、意味を持つqueryを含み、Public ReferenceはlowercaseのcanonicalなUUIDとする。`Authorization`、Cookie、`Idempotency-Key`、`X-Request-Id` などのheaderを含めない。canonical表現の具体的な方式は実装のWork Planで決め、request digestを必ず同じ入力から同じ値になる形にする。
- `SPEC-160 §11` のHMAC fingerprintは相関専用であり、本節の判定に使わない（`OBS-COR-005`）。

**API-IDM-006:** 記録の判定は次のとおりとする。

1. 一意キーの行がない、または期限切れ（DBの `transaction_timestamp()` が `expires_at` 以後）の場合は初回とする。期限切れの行は、request digest・結果の参照・作成時刻を新しい要求のものへ更新して再利用する。
2. 期限内で、request digestが一致する場合はreplayとし、Domain Business Causeから既存結果へ収束する（§52）。新しいBusiness Causeを作らない。同じBusiness Causeについて、元の要求の未完了の部分を既存の回復手順（§29手順7、§48.5）で続けることは許される。例外として、`API-CHK-001`（§29）のreplayと、購入開始（§28）のreplayで既存のOrderに収束した後の§29のCheckout orchestrationで、最新のCheckout Attemptが `FAILED` の場合は、`SPEC-070` `PAY-CHK-010` に従い新しいCheckout Attemptを作ってよい（§29 の「`FAILED` の後のreplay」、`UCR-110-023`）。`FAILED` のAttemptは支払可能なSessionを持たず、作り直さなければ記録のある同じkeyでOrderのCheckoutを開始できないためである。この例外は新しいAttemptだけに限り（購入開始のreplayでも、Order・Allocation・Holdを新しく作らない）、記録を重ねて作らず、request digest・結果の参照・作成時刻を変えない。
3. 期限内で、request digestが一致しない場合は `409 IDEMPOTENCY_KEY_REUSED` とし、Domain stateを変更しない。

**API-IDM-007:** 記録には、結果を再特定するための参照（結果の種類と、その参照の集合）だけを保存する。参照は、Public Referenceを持つresourceでは `public_ref`、Public Referenceを持たないRefund Recordでは `business_cause_key`（`SPEC-100 §23`）とし、複数のresourceに及ぶ結果で元の集合をDomain側の関係から再特定できない場合（既存のexact-match Slotを再利用する `API-ADM-KRK-003` など）は、元の結果の全resourceの参照を保持する（`SPEC-100 §43.1`）。応答body、Checkout URL、Stripe Session ID、個人情報、Email、QRを保存しない。replayの応答は、そのOperationが定めるreplay用のHTTP status（例: 新規 `201`、replay `200`）とし、**現在の状態から作り直した通常の成功response**とする。replay時の結果は各Operationの既存のreplay規則（§29手順2、§30、§46、§48、§48.5など）を優先し、記録が存在することを理由にその規則を上書きしない。

**API-IDM-008:** 記録の保持期間は作成時刻から24時間とする。期限後の記録は存在しないものとして扱う（`API-IDM-006` 1）。期限切れの行の物理削除（purgeの関数・job・role）は定義しない。

**API-IDM-009:** 同じ一意キーの要求が同時に来た場合は、記録のUNIQUEで直列化する。後の要求は先のtransactionの終了を待ち、先がcommitなら `API-IDM-006` の2または3、rollbackなら初回として処理する。期限切れの行を同時に再利用する場合は、UNIQUEではなくrow lockで直列化され、負けた側の条件付きUPDATEが0行になる。その場合は行を読み直し、`API-IDM-006` の2または3で判定する。「処理中」を示す新しいHTTP status・error code・stateを追加しない。待ちは `lock_timeout` の範囲とし、超過した場合は §50 の `55P03` の既存分類に従う。

**API-IDM-010:** 記録が期限切れ・喪失・未作成であっても、同一Domain Business Causeのcritical duplicateはDomain Business Cause / DB unique relationが防ぐ（`API-IDM-001`、`SPEC-170 §28` 項目3）。Domain側に同一Business Causeの一意性がないOperation（§52で「transport key + normalized request」を主とするもの）では、別のkeyの再送は別の要求になりうる。このとき「同じkeyの別内容は `409`」は保証されない（本節の記録は補助である）。

## 19. Common success envelope

単一resource:

```json
{
  "data": {},
  "meta": {
    "request_id": "uuid"
  }
}
```

listも同じ`data`内に`items/page`を持つ。

## 20. Common error envelope

```json
{
  "error": {
    "code": "RESOURCE_NOT_FOUND",
    "message": "Requested resource was not found.",
    "request_id": "uuid",
    "retryable": false,
    "details": null
  }
}
```

`details`はallowlisted validation detail等だけを返す。SQLSTATE、stack trace、Internal ID、Stripe secret、raw QR tokenを含めない。

## 21. Canonical error mapping

| HTTP | Code | 意味 | Retryable |
|---:|---|---|---|
| 400 | `MALFORMED_REQUEST` | JSON / syntax（bodyがUTF-8として正しくないbyte列を含む場合を含む。§13.1。未対応content typeは415 `UNSUPPORTED_MEDIA_TYPE`） | No |
| 400 | `VALIDATION_FAILED` | Zod / field validation（`API-IDM-011` の対象Operationの `Idempotency-Key` の欠落・形式不正を含む） | No |
| 400 | `WEBHOOK_SIGNATURE_INVALID` | Stripe Webhook（§32 `API-WHK-001`）の署名の欠落・不正・timestamp許容時間外、および署名検証の成功の後の拒否（§32 手順5） | No |
| 401 | `AUTHENTICATION_REQUIRED` | credentialなし / invalid session | 条件付き |
| 403 | `EMAIL_VERIFICATION_REQUIRED` | verified email必須 | No |
| 403 | `AUTHORIZATION_DENIED` | Role / Capability不足 | No |
| 404 | `RESOURCE_NOT_FOUND` | not foundまたはowner mismatchを秘匿 | No |
| 405 | `METHOD_NOT_ALLOWED` | 既知pathに対する未対応HTTP method | No |
| 409 | `STATE_CONFLICT` | current stateがoperation precondition不一致 | No |
| 409 | `SOLD_OUT` | Entry capacity不足 | No |
| 409 | `SLOT_UNAVAILABLE` | Karaoke hold / sold / stop / overlap競合 | No |
| 409 | `SLOT_GENERATION_OVERLAP` | Slot batch generationの非同一overlap / all-or-nothing失敗 | No |
| 409 | `INVENTORY_UNAVAILABLE` | Goods inventory不足 | No |
| 409 | `PURCHASE_LIMIT_EXCEEDED` | limit超過 | No |
| 409 | `IDEMPOTENCY_KEY_REUSED` | transport key payload mismatch | No |
| 410 | `BUSINESS_OPPORTUNITY_EXPIRED` | sales / hold / payment opportunity expiry | No |
| 413 | `PAYLOAD_TOO_LARGE` | §13のrequest size上限超過 | No |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | 未対応content type | No |
| 422 | `DOMAIN_RULE_VIOLATION` | syntactically validだがBusiness Rule不成立 | No |
| 422 | `OUTSIDE_CHECKIN_WINDOW` | 通常受付時間外（Entryは `SPEC-080` `TQR-CHK-017` と `valid_from` の前、Karaokeは `SPEC-090`） | No |
| 429 | `RATE_LIMIT_EXCEEDED` | rate limit超過（`SPEC-140` Part XIII） | Yes（`Retry-After`秒後） |
| 424 | `STRIPE_TEMPORARY_FAILURE` | Stripe依存の一時失敗 | Yes |
| 503 | `DATABASE_TEMPORARY_FAILURE` | DB unavailable / retryable tx failure exhausted / statement timeout（§50 `57014`） | Yes |
| 503 | `AUTH_SERVICE_TEMPORARY_FAILURE` | identityを安全に検証不能（JWKSのcacheのkeyでtokenを検証できず、refreshも開始できない場合を含む。`SPEC-150` `REL-AUTH-002`） | Yes |
| 503 | `TEMPORARY_UNAVAILABLE` | その他安全に判定不能（rate limit storeが利用できず上限を判定できない場合を含む） | Yes |
| 409 | `CONSISTENCY_REVIEW_REQUIRED` | 通常競合でなくreview必要 | No |
| 500 | `INTERNAL_ERROR` | 予期しない内部失敗 | 条件付き |

`405 METHOD_NOT_ALLOWED` には、そのpathで対応するHTTP methodを列挙した `Allow` headerを付ける。どのrouteにも一致しないpathは、methodによらず `404 RESOURCE_NOT_FOUND` とする。405 / 415 は `SEC-API-022` の分類であり、Domain state conflictやAuthentication / Authorizationの結果へ変換しない。

`429 RATE_LIMIT_EXCEEDED` には整数秒の `Retry-After` headerを必ず付ける（`SEC-ABU-007`）。`details` は `null` とし、counter key、該当したrule、Email、Auth Subject、IPを含めない。rate limit storeが利用できず上限を判定できない場合は `429` ではなく `503 TEMPORARY_UNAVAILABLE` を返し、上限超過と判定不能を同一視しない（`SEC-ABU-009` / `SEC-ABU-019`）。`429` / `503` を返したrequestはDomain stateを変更しない。段階1（`auth_form_proxy` の段階1bとbody読取り上限を含む）の `429` / `503` はCORS処理より前に返りうるため、exactなWeb originに対してだけ `Access-Control-Allow-Origin` と `Access-Control-Expose-Headers: X-Request-Id, Retry-After` を付ける（`SPEC-140` `SEC-ABU-025`）。

Known DB constraint loserは一律500にしない。`23505` / `23P01`等はconstraint名とcurrent stateを再読込し、既知の競合 / idempotent duplicateへ分類する。未知constraint violationは`INTERNAL_ERROR`か`CONSISTENCY_REVIEW_REQUIRED`として内部監視対象にする。

## 22. Ownership information disclosure

Owner限定resourceで、Public Referenceが存在しない場合と別Ownerに属する場合はどちらも `404 RESOURCE_NOT_FOUND` とする。

`403` は「対象resourceの存在確認を伴わないoperation-level capability denial」に使用する。これによりPublic Referenceを知るだけで他者Data存在を確認できない。

---

# Part IV — Authentication / Principal

## 23. Neon Auth input

Protected APIはNeon AuthのJWT発行API（`authClient.token()`）で取得した最大900秒のJWTを次で受領する。Provider Session tokenをJWTとして扱わない。

```text
Authorization: Bearer <access-token>
```

Browser内のReact SPAがRailwayへ直接送信する。Client supplied `user_id`, `profile_id`, `role`, `permission`, `customer`はPrincipal構築に使用しない。JWTの署名・issuer・audience・期限と現在のIdentity / verified stateは `SPEC-060` / `SPEC-140`、現在状態の限定参照は `SPEC-100 §5.1` に従う。

### 23.1 Neon Auth transport proxy（業務APIではない）

Railway Honoはlogical `PUBLIC_AUTH_ORIGIN` の `/auth/*` でNeon Authの認証transportを中継する。これはNeon所有の認証APIへの限定proxyであり、`/api/v1`のBusiness Operation ID、Business response envelope、冪等性registryには追加しない。

- upstreamは環境固定の `NEON_AUTH_BASE_URL` のみ。公開するmethod / pathは採用SDKと4認証方式に必要なProvider APIへallowlistし、管理API・任意URL転送・任意redirectを公開しない。
- Provider protocolのbody / status / Cookie / redirect / error semanticsを保持する。Session Cookieは認証中継hostのhost-only HttpOnly Cookieとし、`SPEC-140`のOrigin / CSRF / CORS / no-storeを適用する。
- SDKのAuth base URLは中継の `/auth`、JWTのissuer / audience / JWKSはNeonの正規設定値とする。proxy URLをJWT issuerに置き換えない。
- Google provider登録のcallbackはNeonが指定する正規Auth callback、最終SPA復帰先は既存の安全なContinuationとする。両者を混同しない。
- Cookie / redirect書換えを含む正しい中継動作はProvider contract testで検証する。Hono向け公式完成実装があるとは仮定せず、未達時は公開を停止する。

**Canonical `/auth/*` allowlist:** 公開するmethod / pathは次の15経路だけである（pathは `PUBLIC_AUTH_ORIGIN` 配下の `/auth` からの相対）。rate limit classは `SPEC-140` `SEC-ABU-027` / `SEC-ABU-028` が定義し、本表がrouteとの対応の正である。

| # | Method | Path | rate limit class |
|---:|---|---|---|
| 1 | `GET` | `/auth/get-session` | `auth_session` |
| 2 | `GET` | `/auth/token` | `auth_session` |
| 3 | `POST` | `/auth/sign-out` | `auth_session` |
| 4 | `GET` | `/auth/verify-email` | `auth_callback` |
| 5 | `GET` | `/auth/magic-link/verify` | `auth_callback` |
| 6 | `POST` | `/auth/sign-up/email` | `auth_form_proxy` |
| 7 | `POST` | `/auth/sign-in/email` | `auth_form_proxy` |
| 8 | `POST` | `/auth/sign-in/social` | `auth_form_proxy` |
| 9 | `POST` | `/auth/sign-in/email-otp` | `auth_form_proxy` |
| 10 | `POST` | `/auth/sign-in/magic-link` | `auth_form_proxy` |
| 11 | `POST` | `/auth/send-verification-email` | `auth_form_proxy` |
| 12 | `POST` | `/auth/request-password-reset` | `auth_form_proxy` |
| 13 | `POST` | `/auth/reset-password` | `auth_form_proxy` |
| 14 | `POST` | `/auth/email-otp/send-verification-otp` | `auth_form_proxy` |
| 15 | `POST` | `/auth/email-otp/verify-email` | `auth_form_proxy` |

表にないmethod / pathは公開しない。既知pathに対する未対応methodは `405`、どの経路にも一致しないpathは `404` とし、いずれも判定の前に `public_read` のper-IP ruleだけで評価する（`SPEC-140` `SEC-ABU-018`、`SEC-API-022`）。経路の追加・削除・Class変更は本表の変更（`SPEC-110` の変更）であり、実装の許可リストを本表と同一変更で更新する（`API-RLC-004`）。Google OAuthのcallbackは、`/auth/*` を経由するかが外部事実の確認（下記 `UCR-110-002`。`SPEC-180` §17.2 #7）に依存するため、本表に含めない。確認結果が出るまで、全4認証方式の必須契約に従いProduction promotionしない（`SPEC-180` `INF-RLS-008`）。経由することが確認された場合は、本表への追加（method、path、class）を `SPEC-110` の変更として行う。

## 24. Verification ordering

Protected operationは `AR-AZ-*` を次の順で実装する。

1. Public / protected判定
2. token presence / verification
3. Email verified check
4. Auth Subject取得
5. Business Profile resolution / provisioning requirement判定
6. owner relation（self operation）
7. Role Assignment + Capability（staff/admin operation）
8. Domain precondition
9. mutation

Fail Closedとする。

### 24.1 Rate limit evaluation points

rate limit（`SPEC-140` Part XIII）は上記の番号付き手順に次の位置で挿入する。上記1〜9の順序と意味は変更しない。段階1と段階2はDB accessの前に行う。段階3は、対象の認可確認（手順6 / 7）が成功した後、手順8の前に行う（`SPEC-140` `SEC-ABU-029`）。

| 挿入位置 | 内容 |
|---|---|
| 手順1の直後、手順2の前（段階1） | route / methodからclassを確定し、per-IP、webhook source IP、`public_read` のglobalを評価する（`SEC-ABU-017`）。Webhook classのglobal rule、`auth_form_proxy` のidentifier ruleは含まない。guard対象classは、そのIPの同時検証slotを取得したうえで、guard counterを読み取るだけで、記録も拒否もしない（`SEC-ABU-021`、`SEC-ABU-033`。この読取りは判定として数えない）。`auth_form_proxy` のbody読取りは、この評価がadmitしたrequestだけが行う（`SEC-ABU-031`） |
| `auth_form_proxy` のbody読取り後、Providerへの中継の前（段階1b） | (source IP, 正規化済みlogin identifier) の組を評価する（`SEC-ABU-024`） |
| 手順2でtokenの構造検査または署名検証に失敗した直後 | 該当するAuthentication-failure guardを1回の評価として評価する。上限内なら1件を記録して `401`、上限に達していれば記録せず `429` を返す（`SEC-ABU-020` / `SEC-ABU-021`）。token検証に成功したrequestは、guardへ記録せず、guardの失敗数そのものを理由には拒否されない。署名検証は検証枠（通常枠または制限枠）の中で行い、失敗数が上限に達したIP、または同時検証slotを超えて並行するIPのtokenは制限枠で検証され、制限枠が尽きている間は `429` になりうる（`SEC-ABU-033`）。cacheのkeyで検証できずJWKSのrefreshも開始できない場合は `503 AUTH_SERVICE_TEMPORARY_FAILURE`（guardに数えない。`SPEC-150` `REL-AUTH-002`） |
| 手順2の成功後、手順3の前（段階2） | per-auth-subject / per-staff-subject / per-admin-subjectを評価する |
| Webhookの署名検証の成功後、DB accessとReceipt作成の前（段階2） | webhook classのglobal ruleを評価する（`SEC-ABU-030`）。無効署名のrequestはglobal counterを消費しない |
| 購入開始（`API-PUR-CART-001`、`API-PUR-ENTRY-001`、`API-PUR-GDS-001`、`API-PUR-KRK-001`）のみ。手順5の後の `purchase.start` の確認（§28。owner relationを持たないため手順6に相当する確認はなく、認可確認はこのCapabilityの確認である）の成功後、段階3の前 | 読取り専用の購入可否の事前確認（`API-PUR-ELG-001` と同じ判定。書込み・lockなし）。`purchase.start` の確認より前の手順（認証、メール確認、Business Profile解決）または `purchase.start` の確認で拒否されたrequestは、事前確認にも段階3にも到達しない。全対象が購入可能で、読んだ現在の単価と要求数量から求めた合計が `SPEC-030` `BR-SAL-011` の金額の上限以下の場合だけ段階3を評価し、1つでも不可、または合計が上限を超えるなら段階3を評価せず手順8のTransactionへ進む（`SEC-ABU-029`、`UCR-030-006`） |
| 手順6（owner relation）、手順7（Role + Capability）、または購入開始の `purchase.start` の確認の成功後、手順8の前（段階3） | resource key、QR digest、target resource / target profileを、そのkeyの導出に必要な入力の構文検証後に評価する（`SEC-ABU-029`。参照は `API-RLC-006` / `API-RLC-007`）。owner relationを持つself operationでは、手順6のowner-safeな取得が存在確認を兼ね、存在しない・他人の対象は段階3に到達しない。Staff / Admin operationでは、対象の存在確認（手順8以降の照会）より前に評価する（`API-ADM-ROL-003` だけは、対象profileを読取り専用の照会で解決した後）。複数Itemを持つ `API-PUR-CART-001` は、全Itemのdistinctな参照を1回のatomic評価に含める。手順6 / 7が失敗した（`403` / `404`）requestは、段階3のcounterに記録しない。段階3を通過した後に手順8以降で `404` / `409` 等になったrequestは、段階3のcounterを消費したままになる |

**段階2とDB accessの境界:** 段階2が使うAuth Subject識別子は、手順2で検証済みのtokenのclaimから得る値であり、DB accessを必要としない。手順4の「Auth Subject取得」は、この検証済みの識別子を確定する非DBの手順であり、手順3はこの識別子で照会する。DBを参照する最初の手順は手順3（Email verified check）である。手順3は、Identityの存在と確認済み状態を `SPEC-100` §5.1 の限定ビューの現在状態から判定し、JWTのEmail / verified claimに依存しない（§23、`SPEC-060` §8.3、`SPEC-140` `SEC-AUTH-003`）。手順3と手順5（Business Profile resolution）は同じ1回の読取りで取得してよいが、判定は手順3を手順5より先に行う。Identityが存在しEmailが未確認の場合は、Business Profileの有無・整合性を判定せず `403 EMAIL_VERIFICATION_REQUIRED` とする。実装は、token検証とAuth Subject取得（DBなし）を、Email verified checkとPrincipal / Business Profileの解決（DBあり）から分離し、段階2を両者の間に置く。token検証と同じ処理の中でPrincipalをDBで解決する構成のままでは、DB accessの前にrate limitを評価できないため、実装は段階2を置ける形に分離しなければならない。

**段階3と認可確認:** 段階3は、手順5〜7のDB accessの後に評価する。手順5〜7のDB accessは、段階2のsubject ruleで上限が掛かるため、未認可のrequestが無制限にDBへ到達することはない。手順6 / 7（認可確認）が `403` / `404` で終わったrequestは、共有resourceのcounter（正規の管理者・Staff・所有者の枠）を消費しない。認可確認を通過した後に手順8以降で `404` / `409` 等で終わったrequestは、段階3のcounterを消費している（`SPEC-140` `SEC-ABU-013`）。段階3が `429` の場合は、手順8（Domain precondition）とmutationへ進まない。

**評価の独立性:** 段階1、段階2、段階3はそれぞれ独立した評価である。各評価は、その評価の内部でatomicに判定する。後の評価で拒否されたrequestも、前の評価でadmitされたruleのcounterを消費する（`SPEC-140` `SEC-ABU-013`）。

段階1または段階2で `429` を返した時点で、以降の手順（Email verified check、Business Profile resolution、Role / Capability評価、Domain precondition、mutation）へ進まない。段階3で `429` を返した場合は、手順8（Domain precondition）とmutationへ進まない。`503 TEMPORARY_UNAVAILABLE`（rate limit store判定不能）も同様に以降へ進まない。health endpointとCORS preflightはrate limitの対象外である（`SEC-ABU-018`）。

## 25. Profile provisioning

### API-AUTH-001 — Get current principal

- **Method:** `GET`
- **Path:** `/api/v1/self/principal`
- **Actor:** Authenticated User
- **Auth:** required, email verified
- **Capability:** authenticated principal construction
- **Transaction:** read only
- **Response 200:** `auth_subject`そのものはClientへ必須表示しない。`profile_ref`, `capabilities`のうちUI navigationに必要なallowlisted capability、`has_staff_role`, `has_administrator_role`を返してよい。
- **Security:** capability responseはUI補助であり後続request authorizationのAuthorityではない。
- **Trace:** `AR-AUTH-*`, `AR-SES-*`, `AR-ID-*`, `AR-ROLE-*`, `FR-AUTH-*`.

### API-AUTH-002 — Get current Business Profile

- **Method:** `GET`
- **Path:** `/api/v1/self/profile`
- **Capability:** `profile.self.read`
- **Lookup:** verified Auth Subject → `app.business_profiles.auth_subject`
- **Response:** `{ profile_ref: uuid, display_name: string | null, updated_at: isoUtc }`。Display name未設定をメール等で補完しない。
- **Trace:** `PG-MYP-002`, `UF-AUTH-006`, `AR-OWN-*`, `DB-ID-002`.

### API-AUTH-003 — Provision current Business Profile

- **Method:** `POST`
- **Path:** `/api/v1/self/profile/provision`
- **Auth:** required, email verified
- **Body:** `{}`
- **DB primitive:** `INSERT ... ON CONFLICT (auth_subject)` + existing row reselect, `READ COMMITTED`。
- **Success:** `200` if existing, `201` if newly created。
- **Response 201 / 200:** `API-AUTH-002`と同形のprofile（`{ profile_ref, display_name, updated_at }`）。新規作成時の `display_name` は `null` とし、Neon Authの氏名・Emailから補完しない（`SPEC-030` §9.2）。既存の場合は既存行を変更せずに返す（`UCR-110-010`）。
- **Profile relation不整合:** 再select（`SPEC-100` `DB-AUTH-003`）が0件のとき、0件を観測したtransactionではProfileを作らず、`SPEC-150` `REL-AUTH-009` のCaseを同じtransactionでcommitした後に `409 CONSISTENCY_REVIEW_REQUIRED`（`retryable: false`、`details: null`）を返す。応答に `case_ref`、reason code、Auth Subjectを含めない（§49「一般Userへ内部reason codeを返さない」）。retry可能なDB失敗（`40001` / `40P01` / `55P03`）は `REL-AUTH-009` に従いtransaction全体を再評価し、再評価の結果として200 / 201になりうる。retry budgetを使い切れば `503 DATABASE_TEMPORARY_FAILURE`（§50、§51）とする。
- **Idempotency:** Domain key=`auth_subject`。Transport key不要。
- **Trace:** `AR-ID-004`, `DB-TXN matrix: Business Profile provisioning`, `REL-AUTH-005`, `REL-AUTH-009`, `DB-AUTH-003`.

### API-AUTH-004 — Update current Business Profile

- **Method:** `PATCH`
- **Path:** `/api/v1/self/profile`
- **Capability:** `profile.self.update`
- **Body:** strict object `{ "display_name"?: string | null }`。少なくとも1 fieldを要求し、許可Fieldは `display_name` のみ。省略は変更なし、null／trim後空文字はNULLへのclear。`SPEC-030` §9.2に従いwell-formedなUnicode文字列（lone surrogateを含まない）に限り、trim後1〜80 Unicode code points、内部 `Cc` 制御文字は拒否する。lone surrogateをU+FFFDへ置き換えたり除去したりして保存しない。Clientからowner / auth_subject / roleを受けない。
- **DB:** owner rowをAuth Subject relationで更新。mass assignment禁止。
- **Response 200:** `API-AUTH-002`と同形のupdated profile。未知Field／長さ超過／制御文字／well-formedでない値（JSON escape `\uD800` 等に由来するlone surrogateを含む値）は `400 VALIDATION_FAILED` とし、Profileを変更しない。未設定は登録・購入の阻害条件にしない。

---

# Part V — Public API

## 26. Public operation catalog

| Operation ID | Method / Path | 主なResponse | Trace |
|---|---|---|---|
| `API-PUB-001` | `GET /public/event` | Event公開情報 | `FR-PUB-001〜004`, `PG-PUB-001`, `app.events`, `uq_events_public_ref` |
| `API-PUB-002` | `GET /public/faqs` | `PUBLISHED` FAQ | `FR-PUB-005`, `UF-PUB-001` |
| `API-PUB-003` | `GET /public/announcements` | Published list | `FR-PUB-006` |
| `API-PUB-004` | `GET /public/announcements/{announcement_ref}` | Published detail | `PG-PUB-003` |
| `API-PUB-005` | `GET /public/entry-offerings` | Entry sale data | `FR-PUB-007`, `FR-TKT-001〜002` |
| `API-PUB-006` | `GET /public/karaoke/sales` | Karaoke sales guide（§26.3） | `FR-PUB-008`, `PG-KRK-001`, `KRK-AVL-*` |
| `API-PUB-007` | `GET /public/karaoke/days/{date}/buckets` | 1-hour buckets（§26.3） | `PG-KRK-002`, `KRK-AVL-*` |
| `API-PUB-008` | `GET /public/karaoke/days/{date}/slots` | slots（§26.3） | `UF-KRK-001`, `PG-KRK-002` |
| `API-PUB-009` | `GET /public/karaoke/slots/{slot_ref}` | Slot detail / availability（§26.3） | `PG-KRK-003` |
| `API-PUB-010` | `GET /public/goods` | Goods list（§26.2） | `FR-PUB-009`, `FR-GDS-001〜002`, `PG-GDS-001` |
| `API-PUB-011` | `GET /public/goods/{goods_ref}` | Goods detail（§26.2） | `FR-PUB-009`, `PG-GDS-002` |
| `API-PUB-012` | `GET /public/sponsor-logos` | PUBLISHED Logo list | `FR-PUB-015`, `BR-EVT-005`, `app.sponsor_logos` |

Public queryは`DRAFT` / `ARCHIVED`を返さない。availability query failureは空き0へ変換せず`503 TEMPORARY_UNAVAILABLE`。ただし、DBの一時障害（§51）による取得失敗は、availabilityを含め `503 DATABASE_TEMPORARY_FAILURE` とする（§26.1 `API-PUB-READ-006`）。

`API-PUB-012` のfull pathは `GET /api/v1/public/sponsor-logos`。Queryは空のstrict object。Response dataは `{ items: [{ logo_ref: uuid, display_name: string, image_url: httpsUrl, link_url: httpsUrl | null, sort_order: integer }] }`。`sort_order ASC, public_ref ASC` で当該Eventの公開対象全件を返す（「当該Event」とEventの件数の扱いは §26.1 `API-PUB-READ-002`）。0件は `items: []`、DB障害は `503 DATABASE_TEMPORARY_FAILURE`、DBから読んだ行が応答schemaを満たさない検証障害は `503 TEMPORARY_UNAVAILABLE` であり（§26.1 `API-PUB-READ-006`）、空成功に偽装しない。未公開Logo、内部ID、管理情報は返さず、この取得失敗で他の公開APIの成功を取り消さない。URLのCanonical検証は `SPEC-140`、画像の表示失敗時の代替は `SPEC-050` に従う。

## 26.1 Public read contract（`API-PUB-001`〜`API-PUB-005`）

`UCR-110-013`。本節は `API-PUB-001`〜`API-PUB-005` の入力・応答・失敗を定め、共通規則（`API-PUB-READ-001`〜`006`）は `API-PUB-012` にも適用する。新しいState・error code・Capability・DB列は追加しない。Karaoke（`API-PUB-006`〜`009`）とGoods（`API-PUB-010`〜`011`）の応答は本節の対象外である（Goodsは §26.2、Karaokeは §26.3 が定め、共通規則の適用範囲もそれぞれの節で定める）。

**API-PUB-READ-001（入力）:** Queryは6 Operationとも空のstrict objectとし、未知または重複したquery parameterは `400 VALIDATION_FAILED`（`details: null`）とする。公開namespace（§6）では `Authorization` headerとCookieを読まず、付いていても応答を変えない。

**API-PUB-READ-002（Eventの件数）:** 本書の公開readは、Eventが高々1件であること（`SPEC-100` `DB-SEED-001`・`DB-SEED-007`）を前提とし、その1件を「当該Event」とする。Eventが2件以上ある場合、`API-PUB-001`〜`005` と `API-PUB-012` はいずれの行も選ばず `500 INTERNAL_ERROR` とし、全Eventの行を混ぜて返さない。Eventが0件の場合、`API-PUB-001` は `404 RESOURCE_NOT_FOUND`、`API-PUB-004` は `404 RESOURCE_NOT_FOUND`、一覧（`API-PUB-002`、`003`、`005`、`012`）は `items: []` とする。

**API-PUB-READ-003（公開条件）:** FAQ・Announcement・Sponsor Logoは `state = 'PUBLISHED'` の行だけを、server-sideのquery条件として返す（`SPEC-100` `DB-SAL-001`・`DB-SAL-002`）。`DRAFT` / `ARCHIVED` の行、`state`、`created_at` / `updated_at`、Internal IDは返さない（§9、§55）。一覧は当該Eventの公開対象全件を返し、cursorとlimitを持たない（§12のcursorはOwner / Admin listのもの）。

**API-PUB-READ-004（未設定値）:** 全fieldを必須keyとし、DBでnullableな列だけを `| null` とする。未設定の値は `null` のまま返し、推測値・既定値・空文字で埋めない（`BR-EVT-001`、`FR-PUB-002`）。

**API-PUB-READ-005（順序）:** 一覧の順序は次のとおりとし、Clientから順序を受けない（`API-QRY-002`）。

| Operation | 順序 |
|---|---|
| `API-PUB-002` | `sort_order ASC, public_ref ASC` |
| `API-PUB-003` | `published_at DESC, public_ref DESC`（§12） |
| `API-PUB-005` | `created_at ASC, public_ref ASC` |
| `API-PUB-012` | `sort_order ASC, public_ref ASC` |

**API-PUB-READ-006（失敗）:** DBの一時障害（§51）は `503 DATABASE_TEMPORARY_FAILURE` とし、空の一覧・`404` に変換しない。DBから読んだ行が応答schemaを満たさない場合（例: `PUBLISHED` のAnnouncementの `published_at` がNULL）は、その行を推測値で補わず、黙って除外もせず、そのOperationの応答全体を `503 TEMPORARY_UNAVAILABLE` とする。1つのOperationの失敗は、他の公開Operationの成功を取り消さない。成功応答の `Cache-Control` は §19 の共通どおり `no-store` とする。

### API-PUB-001 — Event public information

- **Method / Path:** `GET /api/v1/public/event`
- **Response 200:** `{ event_ref: uuid, name: string, summary: string | null, starts_at: isoUtc | null, ends_at: isoUtc | null, business_timezone: "Asia/Tokyo", venue_name: string | null, venue_details: string | null, access_information: string | null, participant_notices: string | null }`。`participant_notices` はDBの1列をそのまま返し、分割しない。
- **Not found:** Eventが0件なら `404 RESOURCE_NOT_FOUND`（`API-PUB-READ-002`）。
- **Trace:** `FR-PUB-001〜004`, `BR-EVT-001`, `PG-PUB-001`, `SPEC-100` §13.1.

### API-PUB-002 — Published FAQ list

- **Method / Path:** `GET /api/v1/public/faqs`
- **Response 200:** `{ items: [{ faq_ref: uuid, question: string, answer: string, sort_order: integer }] }`。`published_at` は返さない。
- **Trace:** `FR-PUB-005`, `BR-EVT-002`, `DB-SAL-001`, `PG-PUB-001`.

### API-PUB-003 — Published Announcement list

- **Method / Path:** `GET /api/v1/public/announcements`
- **Response 200:** `{ items: [{ announcement_ref: uuid, title: string, published_at: isoUtc, excerpt: string, excerpt_truncated: boolean }] }`。`body` は一覧に含めない。
- **Excerpt:** `body` のUnicode `White_Space` propertyを持つ文字（改行を含む）の連続を1つのU+0020に置き換え、先頭と末尾のU+0020を除いた文字列の先頭から、最大100 Unicode code pointsを `excerpt` とする。省略記号を付けない。正規化後の文字列が100 code pointsを超えて切った場合だけ `excerpt_truncated: true` とする。code point単位で切るため、書記素クラスタの途中で切れることがあり、表示上の扱い（省略記号等）はWeb（`SPEC-050` §11.2）が決める。
- **Trace:** `FR-PUB-006`, `BR-EVT-002`, `DB-SAL-001`, `PG-PUB-001`, `PG-PUB-002`.

### API-PUB-004 — Published Announcement detail

- **Method / Path:** `GET /api/v1/public/announcements/{announcement_ref}`
- **Path:** `announcement_ref` はUUID（§9）。大文字を含むUUIDは小文字のcanonical形式へ正規化して照会する。UUIDでない値は `400 VALIDATION_FAILED`（`details: null`）。
- **Response 200:** `{ announcement_ref: uuid, title: string, body: string, published_at: isoUtc }`。`body` は保存された本文をそのまま返す。
- **Not found:** 存在しない、または `PUBLISHED` でない（`DRAFT` / `ARCHIVED`）Announcementは、区別せず `404 RESOURCE_NOT_FOUND` とし、公開本文を返さない（`SPEC-050` §11.3）。
- **Trace:** `FR-PUB-006`, `BR-EVT-002`, `DB-SAL-001`, `PG-PUB-003`.

### API-PUB-005 — Entry Ticket sale information

- **Method / Path:** `GET /api/v1/public/entry-offerings`
- **範囲:** 当該EventのEntry Ticket Offeringを全件返す。Entry Ticket OfferingはPublication Stateを持たないため、`SUSPENDED` のOfferingも販売停止として返す（`FR-PUB-010`、`SPEC-050` §12.1）。
- **Response 200:** `{ items: [{ offering_ref: uuid, name: string, description: string | null, unit_price: Money, sales_starts_at: isoUtc, sales_ends_at: isoUtc, purchase_limit: integer, availability: "AVAILABLE" | "UNAVAILABLE", unavailable_reason: "SALES_NOT_STARTED" | "SALES_CLOSED" | "SALES_STOPPED" | "SOLD_OUT" | null }] }`。`unit_price` は §11。`availability = "AVAILABLE"` のとき `unavailable_reason` は `null`、`"UNAVAILABLE"` のとき非null。`sales_capacity`、`held_quantity`、`committed_quantity`、残数、`sale_control_state`、check-in windowは返さない（残数の公開設定はない）。
- **販売状態:** 判定時刻は、行を読む同じSQL文の `statement_timestamp()` とする。次の順で最初に当てはまるものを `unavailable_reason` とし（`API-PUR-ELG-001` のreason順。本人条件は含めない）、どれにも当てはまらなければ `AVAILABLE` とする。(1) 判定時刻 < `sales_starts_at` なら `SALES_NOT_STARTED`。(2) 判定時刻 >= `sales_ends_at` なら `SALES_CLOSED`（`BR-SAL-003`）。(3) `sale_control_state = 'SUSPENDED'`、またはEntryの購入を開始できるOperation（`API-PUR-ENTRY-001`、`API-PUR-CART-001`）が当該releaseのroute registry（`API-RLC-001`）に1つも登録されない場合は `SALES_STOPPED`（`UCR-110-004` と同じ扱い）。(4) `sales_capacity - held_quantity - committed_quantity <= 0` なら `SOLD_OUT`。
- **Meaning:** 表示用の公開情報であり、確保・価格保証・購入の認可ではない。本人別の上限・購入可能数は `API-PUR-ELG-001` が返し、購入開始時に全条件を再検証する（`BR-SAL-005`）。
- **Trace:** `FR-PUB-007`, `FR-PUB-010`, `FR-TKT-001〜002`, `BR-SAL-003〜004`, `PG-TKT-001`, `SPEC-100` §15.1.

## 26.2 Goods public read contract（`API-PUB-010`〜`API-PUB-011`）

`UCR-110-015`。本節は `API-PUB-010`・`011` の入力・応答・失敗を定める。新しいState・error code・Capability・DB列は追加しない。

**API-PUB-GDS-001（共通規則と公開の範囲）:** §26.1 の `API-PUB-READ-001`（空のstrict query、`Authorization` headerとCookieを読まない）、`API-PUB-READ-002`（Eventの件数）、`API-PUB-READ-004`（未設定値）、`API-PUB-READ-006`（失敗と `Cache-Control`）を本節の2 Operationにも適用する。Eventが0件の場合、`API-PUB-010` は `items: []`、`API-PUB-011` は `404 RESOURCE_NOT_FOUND`、2件以上の場合はいずれも `500 INTERNAL_ERROR` とする。GoodsはPublication Stateを持たない（`SPEC-030` §8.2・§10.3、`SPEC-100` §15.3）ため、当該EventのGoodsを全件公開対象とし、`sale_control_state = 'SUSPENDED'`、販売期間外、在庫0のGoodsも除外せず販売状態（`API-PUB-GDS-003`）で表す（`SPEC-050` §14.1）。一覧は `created_at ASC, public_ref ASC` の順で全件を返し、Clientから順序を受けず、cursorとlimitを持たない（`API-PUB-READ-003`・`005` と同じ）。

**API-PUB-GDS-002（応答の形）:** 一覧の各itemと詳細は同じ形 `{ goods_ref: uuid, name: string, description: string | null, unit_price: Money, sales_starts_at: isoUtc, sales_ends_at: isoUtc, purchase_limit: integer, availability: "AVAILABLE" | "UNAVAILABLE", unavailable_reason: "SALES_NOT_STARTED" | "SALES_CLOSED" | "SALES_STOPPED" | "SOLD_OUT" | null }` とする。`unit_price` は §11、`description` は保存された値をそのまま返し、一覧でも短縮しない（表示上の短縮はWeb。`SPEC-050` §14.1）。`availability = "AVAILABLE"` のとき `unavailable_reason` は `null`、`"UNAVAILABLE"` のとき非null。`saleable_capacity`、`held_quantity`、`committed_quantity`、残数、`sale_control_state`、`created_at` / `updated_at`、Internal IDは返さない（§9、§55）。

**API-PUB-GDS-003（販売状態）:** 判定時刻は、行を読む同じSQL文の `statement_timestamp()` とする。次の順で最初に当てはまるものを `unavailable_reason` とし（`API-PUR-ELG-001` のreason順。本人条件は含めない）、どれにも当てはまらなければ `AVAILABLE` とする。(1) 判定時刻 < `sales_starts_at` なら `SALES_NOT_STARTED`。(2) 判定時刻 >= `sales_ends_at` なら `SALES_CLOSED`（`BR-SAL-003`）。(3) `sale_control_state = 'SUSPENDED'`、またはGoodsの購入を開始できるOperation（`API-PUR-GDS-001`、`API-PUR-CART-001`）が当該releaseのroute registry（`API-RLC-001`）に1つも登録されない場合は `SALES_STOPPED`（`UCR-110-004` と同じ扱い）。(4) Goods Inventory（`SPEC-100` §38）の `saleable_capacity - held_quantity - committed_quantity <= 0` なら `SOLD_OUT`。

**API-PUB-GDS-004（Goods Inventoryの欠落）:** Goodsに対応するGoods Inventory行がない状態（`SPEC-100` `DB-GDS-001` の違反）は、販売状態を判定できない行として扱う。その行を推測値で補わず、黙って除外もせず、そのOperationの応答全体を `503 TEMPORARY_UNAVAILABLE` とする（`API-PUB-READ-006` のschemaを満たさない行と同じ）。

### API-PUB-010 — Goods list

- **Method / Path:** `GET /api/v1/public/goods`
- **Response 200:** `{ items: [Goods] }`。`Goods` は `API-PUB-GDS-002` の形。0件は `items: []`。
- **Meaning:** 表示用の公開情報であり、確保・価格保証・購入の認可ではない。本人別の上限・購入可能数は `API-PUR-ELG-001` が返し、購入開始時に全条件を再検証する（`BR-SAL-005`）。
- **Trace:** `FR-PUB-009〜010`, `FR-GDS-001〜002`, `BR-GDS-001`, `BR-SAL-003〜005`, `PG-GDS-001`, `SPEC-100` §15.3・§38.

### API-PUB-011 — Goods detail

- **Method / Path:** `GET /api/v1/public/goods/{goods_ref}`
- **Path:** `goods_ref` は §9 のrequest用schema（`publicRefInput`）。大文字を含むUUIDは小文字のcanonical形式へ正規化して照会する。canonical UUIDでない値（nil UUID・max UUIDを含む）は照会前に `400 VALIDATION_FAILED`（`details: null`）。
- **Response 200:** `API-PUB-GDS-002` の形の1件。
- **Not found:** 存在しない、または当該EventのGoodsでないGoodsは、区別せず `404 RESOURCE_NOT_FOUND` とする。
- **Meaning:** `API-PUB-010` と同じ。
- **Trace:** `FR-PUB-009〜010`, `BR-GDS-001`, `BR-SAL-003〜005`, `PG-GDS-002`, `SPEC-100` §15.3・§38.

## 26.3 Karaoke public read contract（`API-PUB-006`〜`API-PUB-009`）

`UCR-110-029`。本節は `API-PUB-006`〜`009` の入力・応答・失敗を定め、§27 のSlotの形・公開しない情報・購入Operationが登録されないreleaseの扱いを具体化する。新しいState・error code・Capability・DB列・Operationは追加しない。

**API-PUB-KRK-001（共通規則と公開の範囲）:** §26.1 の `API-PUB-READ-001`（空のstrict query、`Authorization` headerとCookieを読まない）、`API-PUB-READ-002`（Eventの件数）、`API-PUB-READ-004`（未設定値）、`API-PUB-READ-006`（失敗と `Cache-Control`）を本節の4 Operationにも適用する。当該EventのKaraoke Sales Configuration（`SPEC-100` §15.2）が1件の場合に限り、それを「当該Karaoke販売設定」とする。Eventが0件、または当該EventのKaraoke Sales Configurationが0件（`SPEC-180` `INF-SEED-006` の保留を含む）の場合、`API-PUB-006`・`009` は `404 RESOURCE_NOT_FOUND`、`API-PUB-007`・`008` は `items: []` とする。Eventが2件以上、または当該EventのKaraoke Sales Configurationが2件以上の場合は、4 Operationとも行を選ばず `500 INTERNAL_ERROR` とする。EventとKaraoke Sales Configurationの件数の判定は、Slotの照会（Not found、Slotのない業務日の `items: []`）より先に行う（Pathの `400` はさらに先。`API-PUB-KRK-002`、`API-PUB-009`）。Karaoke Sales ConfigurationとExclusive ScopeはPublication Stateを持たない（`SPEC-030` §8.2、`SPEC-100` §15.2・§27）ため、当該EventのExclusive Scopeに属するSlotを、Slotの `state` によらず公開対象とし、`state` は販売状態（`API-PUB-KRK-004`）で表す（`SPEC-050` §13.2）。

**API-PUB-KRK-002（業務日・hour・Path）:** 業務日とhourは `Asia/Tokyo` で解釈する（§10、`SPEC-090` `KRK-TIM-004`）。Slotの業務日とhourは、`usage_start` を `Asia/Tokyo` で表した日付とhour（0〜23）とし、1つのSlotを1つの業務日・1つのhourにだけ分類する（`SPEC-090` §9.3）。`usage_start` が有限の時刻でないSlotと、`usage_start` を `Asia/Tokyo` で表した日付が年0001〜9999の範囲外のSlotは「業務日を決められないSlot」とし、どの業務日にも分類しない（扱いは `API-PUB-KRK-006`）。`usage_end` / `cycle_end` が次のhourや翌日に入っても、別のhour・業務日に重ねて分類しない。Path `{date}`（`API-PUB-007`・`008`）は §10 のDate-only（`YYYY-MM-DD`）で、年0001〜9999の実在する暦日とし、形式の違う値と実在しない日付（例: `2027-02-30`）は照会前に `400 VALIDATION_FAILED`（`details: null`）とする。Slotが1件もない業務日は `404` にせず、`200` の `items: []` とする（`SPEC-050` §13.2 の「正常取得してSlotが0件」。`API-PUB-KRK-006` の `503` に当たる場合を除く）。販売対象日（`API-PUB-006` の `sale_dates`）は、当該EventのSlot（全 `state`、過去のSlotを含む）の業務日を重複なく昇順に並べたものとする。

**API-PUB-KRK-003（販売案内の販売状態）:** `API-PUB-006` の判定時刻は、行を読む同じSQL文の `statement_timestamp()` とする。次の順で最初に当てはまるものを `unavailable_reason` とし、どれにも当てはまらなければ `AVAILABLE` とする（`API-PUB-005`・`API-PUB-GDS-003` と同じ順。Slotの状態は含めない）。(1) 判定時刻 < `sales_starts_at` なら `SALES_NOT_STARTED`。(2) 判定時刻 >= `sales_ends_at` なら `SALES_CLOSED`（`BR-SAL-003`）。(3) `sale_control_state = 'SUSPENDED'`、またはKaraokeの購入を開始できるOperation（`API-PUR-KRK-001`）が当該releaseのroute registry（`API-RLC-001`）に登録されない場合は `SALES_STOPPED`（`UCR-110-004`）。

**API-PUB-KRK-004（Slotの販売状態）:** §27 の販売状態の判定時刻は、行を読む同じSQL文の `statement_timestamp()` とする。次の順で最初に当てはまるものを `unavailable_reason` とし、どれにも当てはまらなければ `AVAILABLE` とする。(1) Slotの `state = 'HELD'` なら `HELD`。(2) `state = 'SOLD'` なら `SOLD`。(3) `state = 'SALES_STOPPED'`、または `API-PUR-KRK-001` が当該releaseのroute registryに登録されない場合は `SALES_STOPPED`（§27、`UCR-110-004`）。(4) 判定時刻 < 当該Karaoke販売設定の `sales_starts_at` なら `SALES_NOT_STARTED`。(5) 判定時刻 >= `sales_ends_at` なら `SALES_CLOSED`。(6) 当該Karaoke販売設定の `sale_control_state = 'SUSPENDED'` なら `SALES_STOPPED`。(7) 判定時刻 >= `usage_end - 30分` なら `PAYMENT_WINDOW_TOO_SHORT`（`SPEC-090` §9.2 の5）。`HELD` はSlotの `state` で判定し、Holdの期限・所有者を読まない（`SPEC-090` §11.2 により、期限の後も確定までSlotが `HELD` のことがある）。`SPEC-090` §9.2 の条件のうち、4（同一Scopeのoverlap invariant）は `SPEC-100` §28.1 の排他制約により保存されたSlotで常に成立するため評価しない。6（Purchase Limit）は本人の条件であり、公開readでは評価しない（`SPEC-090` `KRK-AVL-003`）。7（correlation不整合またはConsistency Reviewによる販売隔離）は本節では評価しない。`API-PUR-KRK-001` をroute registryに登録する変更は、7の評価（入力とその表し方）を、`API-PUR-KRK-001`（`API-PUR-ELG-001` を含む）と本節（Slotの販売状態と `API-PUB-007` の `available_count`。`SPEC-090` `KRK-AVL-004`）の両方について、同じ変更か先行する変更で定めなければならない。

**API-PUB-KRK-005（応答の形）:** `unit_price` は §11、時刻は §10 のUTCとする。`availability = "AVAILABLE"` のとき `unavailable_reason` は `null`、`"UNAVAILABLE"` のとき非nullとする。

- `API-PUB-006`: `{ name: string, unit_price: Money, sales_starts_at: isoUtc, sales_ends_at: isoUtc, purchase_limit: integer, standard_usage_minutes: integer, standard_maintenance_minutes: integer, availability: "AVAILABLE" | "UNAVAILABLE", unavailable_reason: "SALES_NOT_STARTED" | "SALES_CLOSED" | "SALES_STOPPED" | null, sale_dates: date[] }`。`sale_dates` の各要素は §10 のDate-only。
- `API-PUB-007`: `{ items: [{ hour: integer, total_count: integer, available_count: integer }] }`。`hour` は0〜23。指定の業務日にSlotが1件以上あるhourだけを `hour ASC` で返し、Slotのないhourを0件のitemとして返さない。`total_count` は `state` によらない当該hourのSlot数、`available_count` はそのうち `API-PUB-KRK-004` で `AVAILABLE` となるSlot数とする（`SPEC-090` `KRK-AVL-004`）。
- `API-PUB-008`: `{ items: [Slot] }`。`Slot` は §27 の形。指定の業務日のSlotを `usage_start ASC, public_ref ASC` の順で全件返し、Clientから順序を受けず、cursorとlimitを持たない。
- `API-PUB-009`: §27 の形に、当該Karaoke販売設定の `unit_price: Money` と `purchase_limit: integer` を加えたもの。

**API-PUB-KRK-006（公開しない情報と失敗）:** §27 の他Customer、Hold owner、Order、Reservationの情報に加え、Slotの `state`、`cycle_end`（`SPEC-090` `KRK-TIM-003`）、Exclusive Scope、`generation_cause_key` / `generation_candidate_no`、`sale_control_state`、Karaoke Sales ConfigurationのPublic Reference、`created_at` / `updated_at`、Internal IDは返さない（§9、§55）。DBの一時障害は `503 DATABASE_TEMPORARY_FAILURE`、DBから読んだ行が応答schemaを満たさない場合は `503 TEMPORARY_UNAVAILABLE` とし、空の一覧、`available_count: 0`、`404` に変換しない（`SPEC-090` `KRK-AVL-005`、`API-PUB-READ-006`）。販売状態の判定と業務日・hourの分類に使うDBの値（当該Karaoke販売設定の `sales_starts_at`・`sales_ends_at`・`sale_control_state`、当該Operationが読むSlotの `usage_start`・`usage_end`・`state`）が有限の時刻でない場合、または `SPEC-100` §15.2・§28 の列挙にない場合も、その値が応答に含まれるかどうかによらず、当該Operationの応答全体を `503 TEMPORARY_UNAVAILABLE` とし、その行を推測値で補わず、黙って除外もしない（未知の `state` を `AVAILABLE` として扱わない）。当該Operationが読むSlotは、`API-PUB-006` では当該EventのすべてのSlot（`sale_dates`）、`API-PUB-007`・`008` では指定の業務日に分類されるSlotと当該Eventの業務日を決められないSlot（`API-PUB-KRK-002`）、`API-PUB-009` では指定のSlotとする。読むSlotに業務日を決められないSlotがある場合も、当該Operationの応答全体を `503 TEMPORARY_UNAVAILABLE` とする。したがって業務日を決められないSlotが当該Eventに1件でもあれば、`API-PUB-006` と、指定の業務日によらず（Slotのない業務日を含む）`API-PUB-007`・`008` は `503` とし、指定の業務日による絞り込みでそのSlotを除外しない。当該Karaoke販売設定の値は4 Operationとも読む値とし、Slotの有無（Slotのない業務日、存在しない `slot_ref`）によらずこの規則を適用する。

### API-PUB-006 — Karaoke sales guide

- **Method / Path:** `GET /api/v1/public/karaoke/sales`
- **Response 200:** `API-PUB-KRK-005` の `API-PUB-006` の形。
- **Not found:** Event、または当該EventのKaraoke Sales Configurationが0件なら `404 RESOURCE_NOT_FOUND`（`API-PUB-KRK-001`）。
- **Meaning:** 表示用の公開情報であり、確保・価格保証・購入の認可ではない。本人別の上限・購入可否は `API-PUR-ELG-001` が返し、購入開始時に全条件を再検証する（`SPEC-090` `KRK-AVL-002`・`003`、`BR-SAL-005`）。
- **Trace:** `FR-PUB-008`, `FR-PUB-010`, `FR-KRK-001〜002`, `FR-KRK-006〜007`, `PG-KRK-001`, `SPEC-090` §7.2・§9, `SPEC-100` §15.2.

### API-PUB-007 — Karaoke 1-hour buckets

- **Method / Path:** `GET /api/v1/public/karaoke/days/{date}/buckets`
- **Path:** `{date}` は `API-PUB-KRK-002` のとおり。
- **Response 200:** `API-PUB-KRK-005` の `API-PUB-007` の形。
- **Meaning:** `API-PUB-006` と同じ。
- **Trace:** `FR-KRK-002〜003`, `PG-KRK-002`, `SPEC-090` §9.3・`KRK-AVL-004`・`KRK-AVL-005`.

### API-PUB-008 — Karaoke slots of a business date

- **Method / Path:** `GET /api/v1/public/karaoke/days/{date}/slots`
- **Path:** `{date}` は `API-PUB-KRK-002` のとおり。
- **Response 200:** `API-PUB-KRK-005` の `API-PUB-008` の形。
- **Meaning:** `API-PUB-006` と同じ。
- **Trace:** `FR-KRK-002〜005`, `UF-KRK-001`, `PG-KRK-002`, `SPEC-090` §9.1・`KRK-AVL-001`, `SPEC-100` §28.

### API-PUB-009 — Karaoke Slot detail

- **Method / Path:** `GET /api/v1/public/karaoke/slots/{slot_ref}`
- **Path:** `slot_ref` は §9 のrequest用schema（`publicRefInput`）。大文字を含むUUIDは小文字のcanonical形式へ正規化して照会する。canonical UUIDでない値（nil UUID・max UUIDを含む）は照会前に `400 VALIDATION_FAILED`（`details: null`）。
- **Response 200:** `API-PUB-KRK-005` の `API-PUB-009` の形。
- **Not found:** 存在しない、または当該EventのExclusive Scopeに属さないSlotは、区別せず `404 RESOURCE_NOT_FOUND` とする。Event、または当該EventのKaraoke Sales Configurationが0件の場合も `404`（`API-PUB-KRK-001`）。
- **Meaning:** `API-PUB-006` と同じ。
- **Trace:** `FR-KRK-004`, `FR-KRK-007`, `PG-KRK-003`, `SPEC-090` §9.1・§9.2, `SPEC-100` §28.

## 27. Karaoke public availability schema

```json
{
  "slot_ref": "uuid",
  "usage_start": "2027-...Z",
  "usage_end": "2027-...Z",
  "availability": "AVAILABLE|UNAVAILABLE",
  "unavailable_reason": "HELD|SOLD|SALES_STOPPED|SALES_NOT_STARTED|SALES_CLOSED|PAYMENT_WINDOW_TOO_SHORT|null"
}
```

`unavailable_reason` の判定時刻と判定順、公開の範囲は §26.3（`API-PUB-KRK-001`・`004`）が定める。

Public responseでは他Customer、Hold owner、Order、Reservation情報を返さない。

1-hour bucketは`Asia/Tokyo`の`usage_start`で集約し、取得失敗時に`available_count: 0`を返して成功扱いしない。

Karaokeの購入を開始するOperation（`API-PUR-KRK-001`）が、当該releaseのroute registry（`API-RLC-001`）に登録されない場合、`HELD` / `SOLD` の枠を除くSlotは、販売設定の現在値によらず `availability=UNAVAILABLE`、`unavailable_reason=SALES_STOPPED` とする（`API-PUR-ELG-001` と同じ判定。`UCR-110-004`）。

---

# Part VI — Purchase / Order / Checkout

## 28. Purchase start common request contract

全purchase startは:

- `Authorization` required
- email verified
- Business Profile required
- Capability `purchase.start`
- `Idempotency-Key` required
- replayで既存のOrderに収束した後の§29のCheckout orchestrationでは、最新のCheckout Attemptが `FAILED` なら、`API-IDM-006` の2の例外により `SPEC-070` `PAY-CHK-010` に従って新しいAttemptを作りうる（§29 の「`FAILED` の後のreplay」、`UCR-110-023`）。Order・Allocation・Holdを新しく作らない
- Client price / currency / owner / payment result禁止
- Order Item Snapshotの名称（`UCR-030-005`）: transaction Aで販売条件の判定がすべて成立し、Order Itemを作る時点で、作るSnapshotの名称が `SPEC-030` `BR-SAL-010` に反する場合（規則に反して保存された販売対象の名称から作る場合。DBのCHECK（`SPEC-100` `DB-SAL-003`）が有効なら通常は起きないが、Snapshotの作成の前に本検証を行い、CHECKの `23514` を待たない）は、Order・Allocation・Hold・明細・Goods履行拡張を作らず、数量counterとSlotの状態を更新せずにrollbackし、`500 INTERNAL_ERROR`（`details: null`）とする。replay記録（§18.1）も残らない（`API-IDM-004`）。名称を切り詰め・置換・除去で補正してSnapshotを作らず、`409 STATE_CONFLICT`・`item_failures`・新しいreasonに変換しない。段階3（`SPEC-140` `SEC-ABU-029`）を通過して記録されたcounterは、`API-PUR-CART-001` のCurrencyの場合と同じく記録済みのままとなる。販売条件の判定が不成立の場合は、Order Itemを作らないので本項に当たらず、各Operationの不成立の応答とする。
- 金額の上限（`UCR-030-006`）: (1) 単価: transaction Aで販売条件の判定がすべて成立し、Order Itemを作る時点で、作るSnapshotの単価が `SPEC-030` `BR-SAL-011` の金額の上限（通貨の最小単位で99,999,999）を超える場合（規則に反して保存された販売対象の `unit_amount` から作る場合。DBのCHECK（`SPEC-100` `DB-MNY-003`）が有効なら通常は起きないが、Snapshotの作成の前に本検証を行い、CHECKの `23514` を待たない）は、名称の場合と同じく、Order・Allocation・Hold・明細・Goods履行拡張を作らず、数量counterとSlotの状態を更新せずにrollbackし、`500 INTERNAL_ERROR`（`details: null`）とする。(2) 合計: 販売条件の判定がすべて成立し、Snapshotの名称と単価が規則を満たす場合に、作るOrderの合計（各Order Itemの単価×数量の和。`SPEC-070` `PAY-ORD-007`）が金額の上限を超えるときは、Order・Allocation・Hold・明細・Goods履行拡張を作らず、数量counterとSlotの状態を更新せずにrollbackし、`422 DOMAIN_RULE_VIOLATION`（`details: null`）とする。合計は、`bigint` の範囲を超えうる中間値も正確に扱える整数演算で求める（`SPEC-100` `DB-MNY-003`）。(1)・(2) のいずれもreplay記録（§18.1）は残らず（`API-IDM-004`）、同じkeyの再送は初回として判定し直す。金額を切り詰めず、Orderを分けず、`409 STATE_CONFLICT`・`item_failures`・新しいreasonに変換しない。`API-PUR-CART-001` のCurrencyの `500` は本項より先に判定する（通貨が混在し合計が上限を超えるcartは、本項の `422` ではなくCurrencyの `500` となる）。段階3（`SPEC-140` `SEC-ABU-029`）は、購入開始の事前確認で読んだ各対象の現在の単価と要求数量から求めた合計が金額の上限を超える場合、購入不可の対象がある場合と同じく評価も記録もせず、そのままtransaction Aへ進む（§24.1、`SPEC-140` §99 項目18）。事前確認の合計の判定は段階3を評価するかどうかだけに使い、応答を決めない（`422` はtransaction Aの判定で確定する）。事前確認の合計が上限以内で段階3を通過した後に、事前確認とtransaction Aの間の価格の変更などで (1) または (2) となった場合は、段階3のcounterは記録済みのままとなる（`SEC-ABU-029` (4)）。`API-PUR-ELG-001` はItemごとの判定であり、合計を評価しない（reasonを加えない）。Karaokeの購入はOrder Itemが1件で数量が1なので、合計は単価と等しく、(2) に当たらない。

### API-PUR-CART-001 — Unified Cart purchase start

- **Method / Path:** `POST /api/v1/self/purchases/cart`
- **Auth / Capability:** verified email＋既存Business Profile、`purchase.start`。§28共通契約とIdempotency-Key必須。
- **Body:** strict `{ items: Array<{ kind: 'ENTRY', offering_ref: uuid, quantity: integer } | { kind: 'GOODS', goods_ref: uuid, quantity: integer }> }`。1〜50 Item、quantityは1〜2147483647。各variantもstrict。空配列、同一kind＋参照の重複（UUIDはlowercase canonical形式へ正規化した後に判定する）、Karaoke、Clientの価格／Purpose／Ownerは `400 VALIDATION_FAILED`。
- **Authority:** APIが現在の販売条件・価格・在庫／capacity・有効確保＋確定済み購入数から再検証する。事前eligibility結果は受け取らない。
- **Rate limit:** class `purchase_checkout`（§56.1）。段階3（`SPEC-140` `SEC-ABU-029`）で、body検証の後に全Itemのdistinctな参照（ENTRYは `offering_ref`、GOODSは `goods_ref`）を1回のatomic評価に含める。1つでも上限に達していれば全counterを記録せず `429`（`API-RLC-006`）。段階3の前に購入可否の事前確認を行い、全Itemが購入可能な場合だけ段階3を評価する（`SEC-ABU-029`）。
- **Purpose:** Entryだけなら `ENTRY_TICKET_PURCHASE`、Goodsだけなら `GOODS_PURCHASE`、双方なら `ENTRY_GOODS_PURCHASE`。全Itemを単一Order／単一Checkoutへ束ねる。
- **DB:** `SPEC-100` §§47〜49のProfile→全Offering昇順→全Inventory昇順でlockし、全HELD Allocation・Order・明細・Goods履行拡張・counterを1 Transactionで作成する。1件でも不成立ならOrderを作らず部分確保も残さない。
- **Business conflict:** rollback後に `409 STATE_CONFLICT`、`error.details = { item_failures: [{ kind, target_ref, reasons }] }`。`reasons` は `API-PUR-ELG-001` と同じ有限集合。不成立と確認できた全Itemを識別し、非公開／不存在を区別しない。判定不能なDB障害は503であり、在庫0や競合に変換しない。
- **Event（`UCR-030-007`）:** §18.1 のreplay・`409 IDEMPOTENCY_KEY_REUSED`、§52 の既存Orderへの収束に当たらず、transaction Aでlock後に読めたItem（Entry Ticket Offering、Goods）のうち、販売条件の判定で `NOT_PUBLIC_OR_NOT_FOUND`（`API-PUR-ELG-001`）に当たらないItemの属するEvent（各行の `event_id`）が2つ以上ある場合（`SPEC-030` `BR-ORD-021` に反する組み合わせ）は、他のItemの販売条件の判定の結果にかかわらず、Order・Allocation・明細・Goods履行拡張を作らず、数量counterを更新せずにrollbackし、`422 DOMAIN_RULE_VIOLATION`（`details: null`）とする。replay記録（§18.1）も残らず（`API-IDM-004`）、同じkeyの再送は初回として判定し直す。`409 STATE_CONFLICT`・`item_failures`・新しいreasonに変換せず、Eventごとに別のOrderへ分けない。本項は、下のCurrency（`500`）と、§28 のOrder Item Snapshotの名称（`500`）・金額の上限（`500`・`422`）より先に判定する（Eventをまたぎ `currency` も混在するcartは、Currencyの `500` ではなく本項の `422` となる）。存在しない参照（lock後に読めなかったItem）と非公開のItem（`NOT_PUBLIC_OR_NOT_FOUND` に当たるItem）は比べる対象に含めない。非公開のItemのEventを判定に使わないので、cartの非公開の参照を存在しない参照に置き換えても、本項に当たるかどうかと応答は変わらず、応答から非公開のItemの存在を区別できない（上のBusiness conflict、`API-PUR-ELG-001` の非公開／不存在を区別しない規則）。比べるItemの属するEventが1つ以下（比べるItemが0件の場合を含む）なら本項に当たらず、非公開・不存在を含む販売条件の判定は上のBusiness conflictのとおりとする。購入開始の事前確認（`SPEC-140` `SEC-ABU-029`）はEventを見ないため、段階3の扱いはCurrencyと同じく既存の規則（§24.1）のとおりとし、段階3を通過した後に本項の `422` となった場合は、段階3のcounterは記録済みのままとなる。当releaseのEventは高々1件（`SPEC-100` `DB-SEED-001`、`API-RLC-007`）であり、本項はEventが2件以上ある規則に反した状態でだけ生じる。単一Itemの互換経路（`API-PUR-ENTRY-001`、`API-PUR-GDS-001`）では生じない。
- **Currency（`UCR-030-002`）:** §18.1 のreplay・`409 IDEMPOTENCY_KEY_REUSED`、§52 の既存Orderへの収束、上のEvent（`UCR-030-007`）に当たらず、transaction Aでlock後に読めたItem（Entry Ticket Offering、Goods）のうち、販売条件の判定で `NOT_PUBLIC_OR_NOT_FOUND`（`API-PUR-ELG-001`）に当たらないItemの `currency` が2種類以上ある場合（`SPEC-030` `BR-SAL-009` に反する状態）は、他のItemの販売条件の判定の結果にかかわらず、Order・Allocation・明細・Goods履行拡張を作らず、数量counterを更新せずにrollbackし、`500 INTERNAL_ERROR`（`details: null`）とする。replay記録（§18.1）も残らない（`API-IDM-004`）。`409 STATE_CONFLICT`・`item_failures`・新しいreasonに変換せず、通貨ごとに別のOrderへ分けない。購入開始の事前確認（`SPEC-140` `SEC-ABU-029`）は `API-PUR-ELG-001` と同じ判定で `currency` を見ないため、段階3の扱いは既存の規則（§24.1）のとおりとする。すなわち、事前確認で全Itemが購入可能と判定され、かつ事前確認の合計（`currency` を見ずに求める。§28 の「金額の上限」、`UCR-030-006`）が金額の上限以下の場合は段階3を評価し、上限到達の `429`・判定不能の `503`（上の「Rate limit」、§24.1）で終わればtransaction Aへ進まず、本項に当たらない。段階3を通過した場合だけ、counterが記録された後にtransaction Aで本項の `500` となり、counterは記録済みのままとなる。事前確認で購入不可のItemがあった場合、および全Itemが購入可能でも事前確認の合計が金額の上限を超える場合（例: 通貨の異なる単価50,000,000のItemを数量1ずつ3件）は、段階3を評価・記録せずにtransaction Aへ進み、本項に当たれば `409` の `item_failures` や金額の上限の `422` ではなく本項の `500` となる。存在しない参照（lock後に読めなかったItem）と非公開のItem（`NOT_PUBLIC_OR_NOT_FOUND` に当たるItem）は比べる対象に含めない（`UCR-030-007`）。上のEventと同じく、cartの非公開の参照を存在しない参照に置き換えても、本項に当たるかどうかと応答は変わらず、応答から非公開のItemの存在を区別できない。比べるItemの `currency` が1種類以下（比べるItemが0件の場合を含む）なら本項に当たらず、非公開・不存在を含む販売条件の判定は上のBusiness conflictのとおり `409 STATE_CONFLICT` の `item_failures` とする。単一Itemの互換経路（`API-PUR-ENTRY-001`、`API-PUR-GDS-001`）では生じない。
- **Checkout / Response:** DB commit後だけ§29のCheckout orchestrationを行う。新規作成201、同一試行のreplay200、dataは `{ order_ref, purpose, state, checkout }` で既存purchase成功契約に従う。Checkoutだけが失敗した場合も追跡可能な同じOrderを保持し、§29の失敗契約で返す。Cartを除去してよいのはOrder作成が安全に確認できた場合だけ。
- **Idempotency:** §18のprincipal／Operation／Idempotency-Keyとnormalized request hashを使う。同一keyの異なる内容は409。response loss後は同じOrder／Allocation／Checkoutへ収束させ、新Orderを作らない。
- **Confirmation / release:** 複合Orderは `SPEC-070 PAY-CFM-012〜014` と `SPEC-100 DB-TXN-005` に従い全Itemを一括確定／一括解放。部分権利を通常成功としない。
- **Compatibility:** `API-PUR-ENTRY-001`／`API-PUR-GDS-001` の既存Body・Response・エラー意味を維持する。両者は同じ購入primitiveへ単一Itemを渡す互換経路で、HTTP内部呼出しや別の業務Ruleを作らない。Karaoke APIは独立したまま。
- **Trace:** `FR-CRT-007〜011`, `BR-ORD-013〜019`, `DI-030-013`, `PG-CRT-001`。

### API-PUR-ELG-001 — Owner-scoped bulk purchase eligibility

- **Method / Path:** `POST /api/v1/self/purchases/eligibility`
- **Auth / Capability:** verified email＋既存Business Profile、`purchase.start`。Profile未解決は `409 STATE_CONFLICT` とし、照会中にprovisionしない。
- **Body:** strict `{ items: Array<{ kind: 'ENTRY' | 'GOODS' | 'KARAOKE', target_ref: uuid, requested_quantity: integer }> }`。1〜50件、重複kind＋参照は禁止。数量は1〜2147483647、Karaokeは1のみ。未知Fieldは400。
- **DB / effects:** read-only snapshotで現在値と本人の有効確保＋確定済み購入を評価する。Order／Allocation／Hold／counter／Profile／idempotency recordを含む業務DB write、row lock、Provider callは行わない。参照OperationなのでIdempotency-Keyは不要で、transport replay recordを作らない。
- **Response 200:** `{ items: [{ kind, target_ref, purchasable: boolean, reasons: string[], max_purchasable_quantity: nonNegativeInteger }] }`。入力順を保持する。maxは現在のcapacity／在庫／Account残数の最小、Karaokeは0または1。`purchasable` は要求数量がその範囲内かつ全販売条件成立時だけtrue、true時はreasons空配列。
- **Reasons（この順で重複なく列挙）:** `NOT_PUBLIC_OR_NOT_FOUND`, `SALES_NOT_STARTED`, `SALES_CLOSED`, `SALES_STOPPED`, `SOLD_OUT`, `INSUFFICIENT_QUANTITY`, `PURCHASE_LIMIT_EXCEEDED`, `SLOT_UNAVAILABLE`, `PAYMENT_WINDOW_TOO_SHORT`。非公開／不存在は最初のcodeだけでmax=0とし、非公開情報を返さない。販売停止等で今購入できない場合もmax=0。在庫不足とAccount上限超過は該当理由を区別する。
- **購入経路がmountされないkind（`UCR-110-004`）:** あるkindの購入を開始できるOperation（ENTRY: `API-PUR-ENTRY-001`／`API-PUR-CART-001`、GOODS: `API-PUR-GDS-001`／`API-PUR-CART-001`、KARAOKE: `API-PUR-KRK-001`）が、当該releaseのroute registry（`API-RLC-001`）に1つも登録されない場合、そのkindは販売条件の現在値によらず `purchasable=false`、`max_purchasable_quantity=0` とし、reasonsに `SALES_STOPPED` を含める。非公開／不存在の判定が先にある場合は上記の規則どおり最初のcodeだけを返す。新しいreason・error codeは追加しない。
- **Safety / failure:** 本人をClientから指定させず、他者の購入件数／Hold／Order情報を返さない。全Responseは `Cache-Control: private, no-store`。認証失敗は401／403、DB・認証依存の判定不能は既存503であり、一部を購入可能や空結果に偽装しない。
- **Meaning:** 表示用の瞬時判定で、確保・価格保証・後続購入の認可ではない。購入開始時には必ず再検証する。Guestは公開案内のみを参照し、認証後に本Operationで本人条件を取得する。
- **Trace:** `FR-CRT-005,007`, `FR-TKT-026`, `FR-KRK-007`, `PG-TKT-001`, `PG-KRK-003`, `PG-GDS-002`, `PG-CRT-001`。

### API-PUR-ENTRY-001 — Entry purchase start

- **Method:** `POST`
- **Path:** `/api/v1/self/purchases/entry`
- **Body:**

```json
{
  "offering_ref": "uuid",
  "quantity": 1
}
```

- **Zod:** `offering_ref` は §9 のrequest用schema（`publicRefInput`）, `quantity.int().min(1).max(2147483647)`（`UCR-110-016`。範囲外は `400 VALIDATION_FAILED`。`API-PUR-CART-001` と同じ範囲）。購入上限はDomain settingをserver-side評価。
- **Owner resolution:** token → profile。bodyにprofileなし。
- **Domain preconditions:** sale enabled、Sales Period、capacity、Purchase Limit。
- **DB transaction A:** `READ COMMITTED`; Profile `FOR UPDATE` → Offering `FOR UPDATE`; capacity counter検査; Entry Allocation `HELD`; Order `PREPARED`; Order Item snapshot。`capacity CHECK`, allocation uniqueがfallback。
- **External call:** transaction A commit後にStripe Checkout Session。
- **Checkout orchestration:** section 29。
- **Success:** `201` new Order、またはidempotent replay `200`。`order_ref`, `state`, `checkout`を返す。
- **Conflict（`UCR-110-016`）:** §18.1 のreplay・`409 IDEMPOTENCY_KEY_REUSED`、§52 の既存Orderへの収束に当たらず、transaction Aの判定（Profile・Offeringのlock後に読んだ値による、`API-PUR-ELG-001` と同じ判定）が不成立なら、rollbackの後、reasonsの先頭（`API-PUR-ELG-001` の列挙順）に対応する1つのcodeを返し、`details` は `null` とする。`NOT_PUBLIC_OR_NOT_FOUND` は `404 RESOURCE_NOT_FOUND`、`SALES_NOT_STARTED` と `SALES_STOPPED` は `409 STATE_CONFLICT`、`SALES_CLOSED` は `410 BUSINESS_OPPORTUNITY_EXPIRED`、`SOLD_OUT` と `INSUFFICIENT_QUANTITY` は `409 SOLD_OUT`、`PURCHASE_LIMIT_EXCEEDED` は `409 PURCHASE_LIMIT_EXCEEDED`。Order・Allocation・Order Item・replay記録（§18.1）を作らず、Offeringのcounterを変更しない。判定不能なDB障害は §50・§51 のとおり503であり、在庫0や不成立に変換しない。`item_failures` は `API-PUR-CART-001` だけが返す。
- **Trace:** `FR-TKT-003〜010,025〜026`, `BR-SAL-*`, `BR-ORD-*`, `PAY-CHK-*`, `DB-TXN Entry allocation + Order create`, `INV-010-03,10`.

### API-PUR-KRK-001 — Karaoke purchase start / Hold acquire

- **Method:** `POST`
- **Path:** `/api/v1/self/purchases/karaoke`
- **Body:** `{ "slot_ref": "uuid" }`
- **DB transaction A:** Profile `FOR UPDATE` → Slot `FOR UPDATE`; current availability/time predicate; create Hold `ACTIVE` (`hold_expires_at=acquired+45m` generated); Slot conditional `AVAILABLE -> HELD`; Order `PREPARED`; item snapshot。
- **Constraint:** `ux_karaoke_holds_slot_active`, slot state conditional update, `ex_karaoke_slots_scope_occupancy`。
- **Payment eligibility before Stripe:** payment deadline=Session success+30m must satisfy `<= hold_expires_at - 5m` and `<= usage_end`。Stripeへ送るSessionの `expires_at`（`SPEC-070` §11）も `<= usage_end - 10m` かつ `<= hold_expires_at` とし、Stripe成功後はStripeの `created` が `>= DBの現在時刻 - 5m` であること（時計のずれの検証）も求める（`SPEC-090` §12.3、`UCR-070-001`）。
- **Concurrency loser:** `409 SLOT_UNAVAILABLE`。
- **Trace:** `FR-KRK-007〜018`, `KRK-HLD-*`, `KRK-PAY-*`, `DB-KRK-*`, `INV-010-04`.

### API-PUR-GDS-001 — Goods purchase start

- **Method:** `POST`
- **Path:** `/api/v1/self/purchases/goods`
- **Body:** `{ "goods_ref": "uuid", "quantity": 1 }`
- **DB transaction A:** Profile `FOR UPDATE` → Goods Inventory `FOR UPDATE`; sale / inventory / limit検査; Goods Allocation `HELD`; Order `PREPARED`; Goods Order Item `PENDING_PAYMENT` + snapshot。
- **Constraint:** inventory CHECK, allocation unique。
- **Trace:** `FR-GDS-*`, `BR-GDS-*`, `DB-TXN Goods allocation + Order create`.

## 29. Checkout activation orchestration

### API-CHK-001 — Start / resume checkout

- **Method:** `POST`
- **Path:** `/api/v1/self/orders/{order_ref}/checkout`
- **Capability:** `orders.self.read` + purchase continuation authorization
- **Auth:** owner-safe Order lookup
- **Body:** `{}`
- **Idempotency-Key:** required

処理:

1. owner-safeでOrder取得。
2. `CONFIRMED`等terminalならnew Checkoutを作らずstate conflict。
3. Active Checkoutが存在し使用可能ならそのcheckout URLをreuse。Payment DeadlineがDBの現在時刻以前なら使用可能でなく、URLを返さず `409 STATE_CONFLICT`（`details: null`）とする。使用可能と判定した場合も、URLを返す直前に手順12と同じ確認を行う。processは、判定に使うDBの現在時刻を読むqueryを送る**前**に自processの単調時計を読み、返す直前に、そのDBの現在時刻に単調時計の経過を足した時刻がPayment Deadlineより前であることを確かめる。判定の後の停止や遅延でPayment Deadlineを過ぎていれば、URLを返さず同じ `409 STATE_CONFLICT` とする。Order・Payment Bindingは変えず、失効と解放は `SPEC-150` §42 の `AWAITING_PAYMENT` の照合（Payment Deadline + 5分）に任せる（プロジェクト所有者の決定、2026-12-06。`UCR-070-001`）。再利用するURLは、Payment Bindingに保存したStripe Checkout Session IDでStripeのSessionをread-onlyで取得（retrieve）し、その応答の `url` とする（`UCR-110-023`。URLはDBにも記録（§18.1）にも保存しない。`API-IDM-007`）。取得はDB transactionの外で1回のcall（`SPEC-150` §9 のStripe API requestの10秒のdeadline。§11 のread-only lookupの上限の範囲で、この要求の中では再試行しない）とする（再試行はClientの同じkeyの再送だけとする。`REL-RTY-012`）。取得したSessionの `status` が `open` でない、または `url` がない場合は使用可能でないとして、URLを返さず同じ `409 STATE_CONFLICT`（`details: null`）とする。取得の一時失敗（timeout、5xx、`429` など、問い合わせ直せば得られうるもの）は `424 STRIPE_TEMPORARY_FAILURE`（retryable）、確定的な失敗（認証の失敗、Sessionが見つからない、要求の拒否）は `500 INTERNAL_ERROR`（`retryable: false`、`details: null`）とし、どちらもURLを返さない。いずれの場合もOrder・Payment Bindingを変えない。取得は、Payment Deadlineで使用可能と判定した後、NOOPの記録（`API-IDM-004`）より前に行い、取得が失敗した場合と使用可能でない場合は記録を書かない。取得にかかる時間は上の単調時計の経過に数え、返す直前の確認は取得と記録の後に行う。この確認でPayment Deadlineを過ぎていた場合は、手順12と同じく記録は残り、同じkeyの再送はreplayとして手順3で改めて判定する（`409`）。
4. `PREPARED`ならCheckout Attemptを一意Business Causeとして作成 / recovery。Order `FOR UPDATE` → 最新のAttempt `FOR UPDATE` の順でlockしてから判定し、同じOrderの並行要求（同じkey・別のkeyとも）を直列化する（`SPEC-100` §48）。Stripeを呼ぶ場合は、このtransactionでAttemptの `provider_request_started_at` にDBの時刻を記録してから手順5で閉じる（既に値があれば上書きしない。起点が `NULL` の `PENDING` はProviderを呼んでいないので、起点を記録して同じkeyで呼ぶ）。起点が記録済みで、起点から60秒以内（ちょうど60秒を含む）の `PENDING` は、別の要求がProviderを呼んでいる途中として扱う。この要求はProviderを呼ばず、Attempt・Orderを変えずに既存の `424 STRIPE_TEMPORARY_FAILURE`（retryable）を返す。最初の業務commitの前の拒否なので記録（§18.1）を作らない（`API-IDM-004`。同じkeyのreplayでは先の要求の記録をそのまま残す）。再試行は、先の要求のcommit後なら手順3、60秒を過ぎた後なら下記の `UNKNOWN` の規則に収束する。`provider_request_started_at` から60秒を過ぎても `creation_result=PENDING` のAttemptは、同じtransactionで `UNKNOWN` に変える。この要求のkeyに期限内の記録がない場合（`API-IDM-006` の1。別のkeyで購入の継続を求めた場合など）は、この変換のcommitがこの要求の最初の業務更新なので、§18.1 `API-IDM-004` に従い同じtransactionで記録（Idempotency-Key、request digest、結果の参照としてOrderの `public_ref`）を書く。この要求が期限内の記録のあるkeyのreplay（`API-IDM-006` の2。起点を記録した元の要求が停止し、60秒を過ぎた後に同じkey・同じrequest digestで再送した場合を含む）であれば、既存の記録をそのまま保持して変換する。記録を重ねて作らず、request digest・結果の参照・作成時刻を変えない（変換は同じBusiness Causeの未完了の部分を続けるものであり、`API-IDM-006` の2が許す。一意制約の競合で変換をrollbackしない）。同じkeyで別のrequest digest（別のOrderの購入の継続を含む）は、変換をせずに `409 IDEMPOTENCY_KEY_REUSED` とする（`API-IDM-006` の3）。変換をした要求の応答は下記の `424` だが記録は残り、その後の同じkey・同じrequest digestの再送はreplayとして、その時点のOrderとAttemptの状態から手順1以降を改めて行う（Attemptが `UNKNOWN` のままなら変換をせず、同じく `424` を返し、記録を重ねて書かない。§30 と同じく、replayの応答は改めて判定した結果とする）。変換をせずに既に `UNKNOWN` のAttemptを見ただけの要求は業務更新を持たないので、記録を作らない（`API-IDM-004`）。`UNKNOWN`（変えたものを含む）のAttemptを見た要求は、Providerを呼ばず、Attempt・Orderをそれ以上変えずに `424 STRIPE_TEMPORARY_FAILURE`（retryable）を返し、結果の回復を `SPEC-150` §21.2 のscheduled reconciliationに任せる（`SPEC-150` §21.1 の自動再試行は手順6〜7の元の処理だけのもの）。新しいAttempt・新しいStripe idempotency keyを作らない（`SPEC-150` `REL-PAY-013`、`UCR-150-007`）。
5. DB transactionを閉じる。
6. Stripe Sessionを**DB transaction外**で作成。同Attemptでは同じStripe idempotency key。初回を含む各callの直前に `SPEC-150` §21.1 の30秒の期限（基準は手順4のtransactionを始める前に読んだprocessの単調時計）を確かめ、過ぎていれば呼ばずにAttemptを変えず `424 STRIPE_TEMPORARY_FAILURE`（retryable）を返す（`REL-PAY-013`）。
7. response loss / timeoutでは別keyで新Sessionを作らず同Attemptをretry。
8. Stripe成功後、DB transaction BでOrder `FOR UPDATE` → Attempt `FOR UPDATE`; KaraokeならHold / Slotもlock。
9. exact amount/currency、Payment Deadline（Stripeが返したSession作成時刻 `created` + 30分）、Karaoke時間条件を再検証する。Stripeが返した `expires_at` が手順6で送った値（`provider_request_started_at` の秒未満を切り捨てた時刻 + 30分 + 60秒）と一致すること、`created` + 30分が `expires_at` 以下であること、Payment DeadlineがDBの現在時刻より後であることも確かめる（`SPEC-070` §11、`UCR-070-001`）。ここでのDBの現在時刻は、手順8のlockをすべて取得した後、手順10・11の書込みの直前に一度読んだ値（`clock_timestamp()`）とし、transactionや文の開始時刻（`transaction_timestamp()`・`statement_timestamp()`）を使わない。開始の後にlockの待機やprocessの停止があってPayment Deadlineを過ぎても、古い時刻で期限の確認を通さないためである。processは、この値を読むqueryを送る**前**に自processの単調時計を読み、手順12の確認に使う。単調時計を読んでからDBが値を返すまでの通信の遅延やprocessの停止は、手順12で経過として数えられ、判定は実際より遅い時刻（安全側）になる。読んだ後、commitまでの停止で期限を過ぎた場合は、手順12でURLを返さない。Karaokeの時間条件は `payment_deadline_at <= hold_expires_at - 5分`、`payment_deadline_at <= usage_end`、送った `expires_at <= usage_end - 10分`、送った `expires_at <= hold_expires_at`、Stripeが返した `created` >= DBの現在時刻 - 5分（Stripeの時計の遅れの検証）とする（`SPEC-090` §12.3、`SPEC-100` §32）。
10. Payment Bindingを保存しactive partial uniqueで最大1件。
11. Order `PREPARED -> AWAITING_PAYMENT` conditional update。
12. commit後だけCheckout URLをClientへ返す。返す直前に、手順9で読んだDBの現在時刻に、そのqueryを送る前に読んだ単調時計からの経過を足した時刻が、Payment Deadlineより前であることを確かめる。過ぎていれば（手順9の後、commitの前後でprocessが停止した場合など）URLを返さず、手順3と同じ `409 STATE_CONFLICT`（`details: null`）とする。commit済みのPayment BindingとOrder `AWAITING_PAYMENT` は変えず、失効と解放は `SPEC-150` §42 の照合に任せる。記録（§18.1）は残り、同じkeyの再送はreplayとして手順3で改めて判定する（`409`）。この確認の後、応答がClientに届くまでの遅れは防げないが、Stripeは失効したSessionの支払を受け付けない（`SPEC-070` `PAY-CHK-007`）。この確認（手順3を含む）は、APIのprocessを動かす環境がマシンごとサスペンドされないことを**前提**とする（プロジェクト所有者の決定、2026-12-07）。GCやCPUの制限、schedulingによるprocessの停止は単調時計の経過に数えられるが、マシンのサスペンドの間は単調時計（Linuxの `CLOCK_MONOTONIC` など）が進まないためである。サスペンドは運用上の障害として扱い、この確認では防がない。その場合も、上の応答の遅れと同じく、Stripeは失効したSessionの支払を受け付けず、Orderは `SPEC-150` §42 の照合で扱う。

Stripe成功後にbinding persistenceが失敗した場合、そのSessionを未追跡のActive Checkoutとして返さない。同じAttempt / Stripe idempotency keyでrecoveryし、必要ならOrder `REVIEW_REQUIRED` / Consistency Reviewへ送る。

**手順4〜11の分岐の応答（`UCR-110-023`）:** 上の手順が応答を定めていない次の分岐は、それぞれ次の応答とする（プロジェクト所有者の決定、2026-12-15・2026-12-16。`SPEC-000` §8）。新しいerror code・State・Capability・Operationを追加しない。6の `200` を除き、URLを返さない。記録（§18.1）は、その要求がそれまでに書いたもの（手順4で起点の記録・Attemptの作成・`UNKNOWN` への変換とともに書いた記録など）だけを残し、新たに書かない（`API-IDM-004`）。購入開始（§28）のCheckout orchestrationで同じ分岐が生じた場合も、§28 の「§29の失敗契約」としてこの応答に従う。本節の「Allocation / Holdが有効」は `SPEC-070` `PAY-CHK-010`・`PAY-CHK-013` と同じ意味とする（`RELEASED` / `EXPIRED` 等となったものは有効でない）。

1. **新しいAttemptを作れない（`409 STATE_CONFLICT`、`details: null`）:** 手順4で、新しいAttemptを作る、または起点を記録してStripeを呼ぶ場合（Attemptがない、最新のAttemptが `FAILED`、または起点が `NULL` の `PENDING`）に、OrderのAllocation / Holdが有効でない場合（`SPEC-070` `PAY-CHK-013`）と、`FAILED` の後の新しいAttemptを `PAY-CHK-010` の販売Rule再評価（販売期間と販売制御）が成立せず作れない場合。Attemptを作らず、起点を記録せず、Providerを呼ばず、Orderを変えない（`PREPARED` のまま。取消・失効は `PAY-CHK-010`・`PAY-CHK-013` のとおり既存の経路と `SPEC-150` §42 の `PREPARED` の照合が扱う）。起点が記録済みの `PENDING`（60秒以内のもの、60秒を過ぎたもの）と `UNKNOWN` のAttemptは本項に当たらない。Allocation / Holdが有効かどうかによらず手順4のとおり、60秒を過ぎた `PENDING` の `UNKNOWN` への変換を含めて `424 STRIPE_TEMPORARY_FAILURE` とする（`SPEC-150` `REL-PAY-013`）。
2. **Sessionが作られないことが確定した失敗（`500 INTERNAL_ERROR`、`retryable: false`、`details: null`）:** 手順6〜7で、StripeがSessionを作らずに要求を確定的に拒否した場合（`SPEC-150` §8 の `PERMANENT_FAILURE`。認証の失敗、要求の拒否など）と、送る前の入力の検証で要求を送れないと確定した場合。7の条件でAttemptを `FAILED` とし、Orderを変えない（`PREPARED` のまま。`SPEC-070` §13）。同じ原因のまま再送しても同じ失敗になるため `retryable: false` とする。原因の修復の後の購入の継続は、手順4で `PAY-CHK-010` に従い新しいAttemptを作りうる（下記の「`FAILED` の後のreplay」を含む）。同じkeyの以前のcallでSessionが作られた可能性が残る場合は確定に当たらない。本項ではなく `SPEC-150` §8 の `UNKNOWN_RESULT` として、7の条件でAttemptを `UNKNOWN` とし、手順4の `UNKNOWN` と同じ `424 STRIPE_TEMPORARY_FAILURE` とする（`SPEC-150` `REL-GEN-008`、`SPEC-070` `PAY-CHK-009`）。Attemptを変えなかった場合は7による。
3. **transaction Bの再検証の不成立（`424 STRIPE_TEMPORARY_FAILURE`、retryable）:** この要求のAttemptが `PENDING` または `UNKNOWN` で、そのAttemptのPayment Bindingがない場合に、手順8〜9で、金額・通貨、Stripeが返した `expires_at` と `created`、Payment Deadline、Karaokeの時間条件のいずれかの再検証、またはOrderが `PREPARED` であることとAllocation / Holdが有効であることが成立せず、Payment Bindingを保存しない場合。transaction BでAttemptを `UNKNOWN` とし（既に `UNKNOWN` ならそのまま。`SPEC-100` `DB-TXN-003`）、Orderを変えない。結果の回復は `SPEC-150` §21.2 のscheduled reconciliationに任せる（判定不能の扱いは `SPEC-150` `REL-PAY-015` に従う。照合のsame-key result recoveryが返したSessionが同規則の即時の判定不能に当たれば30分を待たず、当たらなければ30分で確定しなければ `REL-PAY-005` に従う。即時の判定不能には、金額・通貨・`expires_at`・`created` の不成立のほか、Orderの状態・Payment Deadline・Allocation / Hold・Karaokeの時間条件のためにbindできず、read-only lookupが `open` または `complete` を返した場合を含む）。その後の購入の継続は手順4の `UNKNOWN` の規則で `424` となる。金額・通貨の不一致は、加えて `SPEC-160` `OBS-PAY-003` の `CONSISTENCY_FAILURE` としてlogする。別のOrderとのSession IDの衝突は本項ではなく5、Attemptが既に解決している場合は6とする。
4. **DBの保存の失敗・commitの成否不明（`503 DATABASE_TEMPORARY_FAILURE`、retryable）:** transaction B（手順8〜11）がDB障害、またはretry上限を使い切ったretryable error（§50）で失敗した場合、commitの成否が不明な場合（§51）、および手順6〜7の結果（`FAILED`・`UNKNOWN`）をAttemptに記録するtransactionが同じく失敗した、または成否が不明な場合。Stripeの結果によらず本項の応答とする（2の失敗を記録するtransactionが失敗した、または成否が不明な場合も `503`。Attemptが7の条件に当たらず記録しない場合は7）。transaction Bが失敗した後は、上の段落のとおりそのSessionを返さない。Attemptは記録できた結果か、transaction Bの前の状態のまま残る。この要求のStripe呼出しの間に、別の購入の継続が `REL-PAY-013` の60秒を過ぎた `PENDING` を `UNKNOWN` に変えていれば、transaction Bのrollbackの後も `UNKNOWN` のままであり、その後に `SPEC-150` §21.2 の照合が `SUCCEEDED` または `FAILED` に解決していれば、その解決済みの状態のままである。どちらもなければ `PENDING` のままである（transaction Bの失敗の後は、後続のtransactionで、Attemptが `PENDING` のままの場合に限り `UNKNOWN` と記録してよい。commit済みで `SUCCEEDED` なら変えない。`SPEC-100` `DB-TXN-003`）。`PENDING` は `REL-PAY-013` の60秒を過ぎた後に、`UNKNOWN` は `SPEC-150` §21.2 で回復の対象になり、解決済みのAttemptは変えない。再送は、その時点のOrderとAttemptの状態から手順1以降で改めて判定する（transaction Bがcommit済みなら手順3に収束する）。
5. **別のOrderとのSession IDの衝突（`500 INTERNAL_ERROR`、`retryable: false`、`details: null`）:** Stripeが返したSession IDが、別のOrderのPayment Bindingに既に保存されている場合（`SPEC-070` §10 の7、`SPEC-100` `DB-PAY-002`）。transaction Bの読取りで見つけた場合も、Payment Bindingの保存がSession IDの一意制約（`23505`）に当たった場合も同じとする。Payment Bindingを保存せず、Orderを変えない。読取りで見つけた場合は、この要求のAttemptが `PENDING` または `UNKNOWN` ならtransaction Bで `UNKNOWN` とする（既に `UNKNOWN` ならそのまま）。一意制約の場合はtransaction Bをrollbackするので、このtransactionではAttemptを変えない。後続のtransactionで、Attemptが `PENDING` のままの場合に限り `UNKNOWN` と記録してよく（`SPEC-100` `DB-TXN-003`）、記録しない、またはできない場合は `PENDING` のまま残り、`REL-PAY-013` の60秒を過ぎた後に `UNKNOWN` になる。この要求のStripe呼出しの間に、別の購入の継続が60秒を過ぎた `PENDING` を既に `UNKNOWN` に変えていた場合は、rollbackの後も `UNKNOWN` のままである。どちらの場合も、その後の購入の継続は手順4の規則で `424` となる。`SPEC-150` §8 の `CONSISTENCY_FAILURE` としてlogし、Reviewは `SPEC-150` §21.2 の照合が扱う（照合のsame-key result recoveryが返したSessionでも衝突すれば、`REL-PAY-015` の即時の判定不能として30分を待たない）。
6. **この要求のAttemptが既に解決している（`200`、または `500 INTERNAL_ERROR`、`retryable: false`、`details: null`）:** 手順8のlockの後、この要求のAttemptに、Stripeが返したものと同じSession IDのPayment Bindingが既にあり、そのBindingがactiveでOrderが `AWAITING_PAYMENT` の場合（元の要求の停止中に §21.2 の照合が同じSessionをbindした場合など）は、何も書かずに手順12の確認を行う。Payment Deadlineより前なら `200`（`reused: true`。`url` はこの要求の手順6でStripeが返したもの）、過ぎていれば手順12と同じ `409 STATE_CONFLICT`（`details: null`）とする。手順12の時刻には、このtransactionでlockの後に読んだDBの現在時刻と、そのqueryの前に読んだ単調時計を使う。この要求のAttemptのPayment BindingのSession IDがStripeの返したものと違う場合、Bindingがあっても上に当たらない場合（Bindingがactiveでない、Orderが `AWAITING_PAYMENT` でない）、およびAttemptが `SUCCEEDED`・`FAILED` でそのAttemptのPayment Bindingがない場合は、Attempt・Order・Payment Bindingを変えずに `500 INTERNAL_ERROR`（`retryable: false`、`details: null`）とし、`SPEC-150` §8 の `CONSISTENCY_FAILURE` としてlogする。
7. **結果の記録の時点でAttemptが既に変わっている（`424 STRIPE_TEMPORARY_FAILURE`、retryable）:** 手順6〜7の結果（2の `FAILED`、`SPEC-150` §8 で明確に未受理と確定した `FAILED`、Stripeの結果不明などの `UNKNOWN`）をAttemptに記録するtransactionは、Order `FOR UPDATE` → Attempt `FOR UPDATE` の順でlockしてから（`SPEC-100` §48 のCheckout Bindingの行と同じ順序）Attemptの現在の状態を確かめ、`FAILED` は `PENDING` のAttemptだけ、`UNKNOWN` は `PENDING` または `UNKNOWN` のAttemptだけを変える。元の要求の停止中に、購入の継続が60秒を過ぎた `PENDING` を `UNKNOWN` に変えた後に `FAILED` を記録しようとする場合や、§21.2 の照合がSessionをbindした（`SUCCEEDED`）、または非作成 / 再利用不能を確定した（`FAILED`。基準は `SPEC-150` `REL-PAY-014`）後に記録しようとする場合など、Attemptがこの条件に当たらないときは、Attempt・Order・Payment Bindingを変えず、記録しようとした結果によらず `424 STRIPE_TEMPORARY_FAILURE`（retryable）とする。`UNKNOWN` のAttemptを元の要求が `FAILED` にしないので、`PAY-CHK-010` の新しいAttemptは、照合が非作成 / 再利用不能を確定するまで作られない（同じOrderに支払可能なSessionを2つ作らない。`PAY-CHK-009`・`PAY-CHK-011`）。再送は手順1以降で改めて判定し、Attemptが `SUCCEEDED` なら手順3、`UNKNOWN` なら手順4の `424`、照合が確定した `FAILED` なら手順4の `PAY-CHK-010` に従う。`UNKNOWN` のAttemptに `UNKNOWN` を記録する場合は条件に当たり、Attemptは `UNKNOWN` のままで、error codeなどの記録の項目だけが更新されうる。応答は手順4の `UNKNOWN` と同じ `424` である。このtransactionの失敗・成否不明は4とする。
8. **transaction Aで、最新のAttemptが `SUCCEEDED` なのにOrderが `PREPARED`（`500 INTERNAL_ERROR`、`retryable: false`、`details: null`）:** 手順4で、Orderが `PREPARED` で、最新のAttemptが `SUCCEEDED` で、そのAttemptのPayment Bindingがない場合。transaction BはAttemptの `SUCCEEDED` とPayment Bindingを同じcommitで保存し、Orderを `AWAITING_PAYMENT` へ進めるので、通常は起きない状態である。Providerを呼ばず、Attempt・Order・Payment Bindingを変えず、`SPEC-150` §8 の `CONSISTENCY_FAILURE` としてlogする（6の、transaction Bで `SUCCEEDED` なのにPayment Bindingがない場合の `500` と同じ扱い）。

**`FAILED` の後のreplay（`UCR-110-023`）:** 同じkey・同じrequest digestのreplay（`API-IDM-006` の2。購入開始（§28）のreplayで既存のOrderに収束した後の本節のCheckout orchestrationを含む）も手順1以降を改めて行い、最新のAttemptが `FAILED` なら手順4で `PAY-CHK-010` に従い新しいAttemptを作りうる（2の後や、`SPEC-150` §8 で明確に未受理と確定して `FAILED` になった後の同じkeyの再送など）。Checkout Attemptは手順4のとおり一意のBusiness Causeだが、この新しいAttemptは `API-IDM-006` の2が明示する例外として作る（同じ購入の継続の要求の未完了の部分、すなわちOrderのCheckoutを開始することを続けるもの）。記録は重ねて作らず、request digest・結果の参照・作成時刻を変えない。Orderの支払可能なActive Checkoutは最大1つのままである（`PAY-CHK-011`）。

**Response 200:**

```json
{
  "data": {
    "order_ref": "uuid",
    "state": "AWAITING_PAYMENT",
    "checkout": {
      "url": "https://checkout.stripe.com/...",
      "payment_deadline": "...Z",
      "reused": false
    }
  }
}
```

Stripe Session ID自体をBrowserへ必要以上に露出しない。URLはそのCustomerが遷移するために必要な期間だけ返す。

Trace: `PAY-CHK-001〜013`, `DB-PAY-*`, `ux_payment_bindings_order_active`, `DB-TXN Checkout Binding + Order AWAITING_PAYMENT`.

## 30. Pre-payment cancel

### API-ORD-002 — Cancel pre-payment Order

- **Method:** `POST`
- **Path:** `/api/v1/self/orders/{order_ref}/cancel`
- **Capability:** `orders.self.read`（`API-CHK-001` と同じ。新しいCapabilityを追加しない）
- **Auth:** owner-safe Order lookup（§24の手順1〜6）。存在しないOrderと他人のOrderは同じ `404 RESOURCE_NOT_FOUND` とし、段階3のcounterを消費しない（`API-RLC-006`）。
- **Body:** `{}`
- **Idempotency-Key:** required（§18、`API-IDM-011`）
- **対象Purpose:** `ENTRY_TICKET_PURCHASE`・`GOODS_PURCHASE`・`ENTRY_GOODS_PURCHASE`。`KARAOKE_PURCHASE` のOrderの取消の判定と応答は本節で定めず、Karaokeの購入経路をmountする前に後続のUCRで定める。Karaokeはpayment uncertaintyならSlotを販売へ戻さず`REVIEW_REQUIRED`とする規則は維持する（`UCR-110-020`）。

処理（Entry・Goods・複合）:

1. owner-safeでOrderを取得する。続けて、下の表の状態別の判定より**前**に、同じ一意キー（`API-IDM-005`）の有効な記録をlockせずに読み、`API-IDM-006` で判定する。request digestが一致しない記録（別のOrderの取消に使ったkeyを含む）があれば、Orderの状態を問わず `409 IDEMPOTENCY_KEY_REUSED` を返し、何も変えず、Providerを呼ばない。一致する記録があればreplayとして、記録がなければ初回として、状態別の判定へ進む。この読取りの後に同じkeyの記録が別の要求によってcommitされた場合は、記録を書く位置（手順2の最小のtransaction、解放のtransaction、`CANCELED` のNOOPの最小のtransaction）で `API-IDM-009` に従って判定する。記録を書かずに返す応答（`PREPARED` の `424`、終端Stateの `409`）は、何も変えず外部の効果も持たないので、読取りの後にcommitされた記録とは照合しない。
2. Orderが `AWAITING_PAYMENT` で手順3のProvider operationを行う場合は、その**前**に、記録（§18.1）だけを書く最小のtransactionで、key・request digest・結果の参照（当該OrderのPublic Reference）を確定する（`API-IDM-004`）。このtransactionは業務rowをlockせず、Provider呼出しの前にcommitする。判定は `API-IDM-006` に従う。同じkeyで別の要求（path の `order_ref` が異なる要求を含む）の記録があれば `409 IDEMPOTENCY_KEY_REUSED` を返し、Providerを呼ばない。同じkeyの同時要求はこのtransactionのUNIQUEで直列化され（`API-IDM-009`）、後の要求は先の記録で判定する（一致すればreplayとして手順3へ進み、一致しなければ `409 IDEMPOTENCY_KEY_REUSED`）。`PREPARED` と、手順1で判定が決まるState（`CANCELED` と他の終端State）では、Providerを呼ばないので、このtransactionを置かず、記録は `API-IDM-004` の通常の位置（手順4〜6の解放のtransaction、または `CANCELED` のNOOPの最小のtransaction）で書く。
3. 下の表に従い、必要な場合だけ、`SPEC-150` `REL-PAY-016` の手順で、Active Checkout（有効なPayment BindingのSession）についてStripeへ照会し、支払可能性を終了させるProvider operationを行い、その結果を確認する（`SPEC-070` §27、`UCR-150-010`）。結果は「成功Paymentあり」「終了を確認」「未確定」の3つで、下の表の `AWAITING_PAYMENT` の3行に対応する。Provider呼出しは**DB transaction外**で行う。
4. 解放のtransactionで、`SPEC-100` §47の既存Order共通順（Order → 全Entry Allocation → 全Goods Allocation → 全Offering → 全Inventory → Goods Order Item）にlockし、Order lockの後にOrderのStateとCheckout Attemptを読み直して、手順3の前提が変わっていないことを確かめる。手順2で記録を確定した場合は、このtransactionで記録を重ねて書かない。
5. counterを下げる前に `SPEC-150` `REL-REC-018` の確認を行う。
6. `HELD` Allocationだけを `RELEASED` にしてcounterを条件更新し、`PENDING_PAYMENT` のGoods Order Itemを `CANCELED` にし（`SPEC-030` §16.3）、Orderを `CANCELED` にする。全て成立するか何も成立しない（`SPEC-100` §48）。

判定と応答:

| Orderの状態と条件 | 取消 | 応答 |
|---|---|---|
| 存在しない、または他人のOrder | しない | `404 RESOURCE_NOT_FOUND` |
| 手順1の読取り、または手順2で、同じkeyに別の要求の記録がある（同時要求で先に記録を確定した要求を含む）。下の状態別の行より優先する | しない。Providerを呼ばない | `409 IDEMPOTENCY_KEY_REUSED`（`API-IDM-006` の3） |
| `PREPARED` で、Checkout Attemptが0件、または全件 `FAILED`（Session非作成が確定） | する。Providerを呼ばない | `200` |
| `PREPARED` で、上記以外（Attemptが `PENDING`・`UNKNOWN`、または `SUCCEEDED` でPayment Bindingがない） | しない | `424 STRIPE_TEMPORARY_FAILURE`（retryable） |
| `AWAITING_PAYMENT` で、成功Paymentがなく、Sessionの支払可能性が終わったことをProviderで確認できた（`REL-PAY-016` の「終了を確認」） | する | `200` |
| `AWAITING_PAYMENT` で、成功Paymentがあった（`REL-PAY-016` の「成功Paymentあり」） | しない（確定はWebhookか照合が行う） | `409 STATE_CONFLICT`（`details: null`） |
| `AWAITING_PAYMENT` で、Providerの照会・失効が一時失敗、または結果不明（`REL-PAY-016` の「未確定」。照会の失敗、Sessionが `complete` で `paid` でない、`expired` で `unpaid` でない、失効の後もSessionが `open` のまま、失効の拒否の後の照会で確定しない場合を含む） | しない。`REVIEW_REQUIRED` にせず、資源を解放しない（`SPEC-070` `PAY-FLR-002`） | `424 STRIPE_TEMPORARY_FAILURE`（retryable） |
| 手順4でOrderのlockの後に読み直した前提が変わった（Provider確認の後に新しいCheckout Attemptがある、Stateが変わった） | しない | `409 STATE_CONFLICT`（`details: null`）。読み直したStateが `CANCELED` なら下の `CANCELED` の行 |
| 手順5でcounterが不足した（`SPEC-150` `REL-REC-018`） | しない。Caseをcommitする | `409 CONSISTENCY_REVIEW_REQUIRED`（`details: null`。§49） |
| `CANCELED` | しない（既存の結果） | `200` |
| `CONFIRMED`・`PAYMENT_FAILED`・`EXPIRED`・`REVIEW_REQUIRED` | しない | `409 STATE_CONFLICT`（`details: null`） |
| DB障害、retry上限の超過、commitの成否不明 | 不明 | `503 DATABASE_TEMPORARY_FAILURE`（§50、§51） |

- `424` と `409` は、Order・Allocation・counter・Goods Order Itemを変えない。手順2の記録を確定する前に決まる `424`・`409`（`PREPARED` の `424`、手順1で判定が決まる終端Stateの `409`）は記録（§18.1）を作らず、同じkeyの再送は初回として再判定する（最初の業務commitが成立していない。`API-IDM-004`）。手順2で記録を確定した後の `424`・`409`（Providerの結果不明、成功Payment、lockの後の前提の変化、counterの不足）では記録が残り、同じkeyの再送はreplayとして、その時点のOrderの状態から手順1以降を改めて行う（`API-IDM-006` の2の、同じBusiness Causeの未完了の部分の継続。Providerの照会・失効は同じOrderについて繰り返しても効果が変わらない）。このreplayの応答は改めて判定した結果とし、`200` に限らない（`API-IDM-007` のとおり、本節の規則を優先する）。`409 CONSISTENCY_REVIEW_REQUIRED` のCaseの起票は業務更新に当たらず、解放のtransactionでは記録を書かない（`SPEC-150` `REL-REC-018`）。
- `AWAITING_PAYMENT` で終了を確認した後、手順4の解放のtransactionより先に、Stripeの `checkout.session.expired` のWebhook（本システムの失効によるものを含む。`SPEC-070` §20）がOrderを `EXPIRED` にした場合は、手順4で読み直したStateが変わっているため、表の「手順4でOrderのlockの後に読み直した前提が変わった」行の `409 STATE_CONFLICT` とする。Orderは `EXPIRED` のままとし（資源の解放はWebhookの処理が行う）、新しい応答を設けない（`UCR-150-010`）。
- 解放しなかった `PREPARED` / `AWAITING_PAYMENT` のOrderは、既存のreconciliationが扱う（`PREPARED` のCheckout Attemptは `SPEC-150` §21.2、`AWAITING_PAYMENT` は `SPEC-150` §42）。
- **Success:** 初回・replayとも、取り消した場合と既に `CANCELED` の場合は `200`。`data` は `API-ORD-001` のitemと同じ形とし、取消後の現在の状態から作る（`API-IDM-007`）。
- **Idempotency:** terminal `CANCELED` replayは200 existing result。既に `CANCELED` のOrderの `200` も記録を書く（`API-IDM-004` のNOOP）。Provider operationの前の記録（手順2）により、別のOrderや別の内容に同じkeyを使った要求は、Active Checkoutを失効させる前に `409 IDEMPOTENCY_KEY_REUSED` になる。
- **Trace:** `PAY-FLR-*`, `KRK-HLD-*`, `BR-GDS-006`, `REL-REC-018`, `REL-PAY-016`, `DB-TXN Payment failure / cancel / expiry resource release`.

## 31. Owner Order APIs

### API-ORD-001 — Order list

`GET /api/v1/self/orders`

Capability `orders.self.read`。Profile relationをquery条件へ含む。

- Queryは §12 の `limit` と `cursor` だけとし、他のquery parameterは `400 VALIDATION_FAILED` とする。sortは §12 のOwner Order list（`created_at DESC, public_ref DESC`）。
- cursorは §12 `API-QRY-005` に加え、本人のBusiness Profileに結び付けて署名する。別のBusiness Profileへ発行されたcursorは署名の不一致として `400 VALIDATION_FAILED`（`details: null`）とする。
- `data` は §12 の `{ items, page }` とし、itemは次の形とする。

```json
{
  "order_ref": "uuid",
  "purpose": "ENTRY_TICKET_PURCHASE|KARAOKE_PURCHASE|GOODS_PURCHASE|ENTRY_GOODS_PURCHASE",
  "state": "PREPARED|AWAITING_PAYMENT|CONFIRMED|PAYMENT_FAILED|CANCELED|EXPIRED|REVIEW_REQUIRED",
  "outcome": "PENDING|CONFIRMED|TERMINAL_FAILURE|REVIEW_REQUIRED",
  "created_at": "YYYY-MM-DDTHH:mm:ss.sssZ",
  "total": {"amount": "3500", "currency": "JPY"},
  "items": [
    {"kind": "ENTRY|GOODS|KARAOKE", "name": "購入時の名前", "quantity": 1}
  ]
}
```

- `items` はOrder Itemを `line_no` 昇順に並べる。`name` は購入時のSnapshot（`SPEC-100` §17 `item_name_snapshot`）。
- `outcome` は `PREPARED`・`AWAITING_PAYMENT` → `PENDING`、`CONFIRMED` → `CONFIRMED`、`PAYMENT_FAILED`・`CANCELED`・`EXPIRED` → `TERMINAL_FAILURE`、`REVIEW_REQUIRED` → `REVIEW_REQUIRED` とする。

### API-ORD-003 — Order detail / Purchase Status

`GET /api/v1/self/orders/{order_ref}`

Capability `orders.self.read`。owner-safe Order lookup（存在しないOrderと他人のOrderは同じ `404 RESOURCE_NOT_FOUND`）。

Responseは `API-ORD-001` のitemの `items` を次の明細に置き換え、`notification_summary`・`receipt`・`entitlements` を加えたものとする。

```json
{
  "order_ref": "uuid",
  "purpose": "ENTRY_TICKET_PURCHASE|KARAOKE_PURCHASE|GOODS_PURCHASE|ENTRY_GOODS_PURCHASE",
  "state": "PREPARED|AWAITING_PAYMENT|CONFIRMED|PAYMENT_FAILED|CANCELED|EXPIRED|REVIEW_REQUIRED",
  "outcome": "PENDING|CONFIRMED|TERMINAL_FAILURE|REVIEW_REQUIRED",
  "created_at": "YYYY-MM-DDTHH:mm:ss.sssZ",
  "total": {"amount": "3500", "currency": "JPY"},
  "items": [
    {
      "line_no": 1,
      "kind": "ENTRY|GOODS|KARAOKE",
      "target_ref": "uuid",
      "name": "購入時の名前",
      "quantity": 1,
      "unit_price": {"amount": "3500", "currency": "JPY"},
      "subtotal": {"amount": "3500", "currency": "JPY"},
      "slot": {"usage_start": "...Z", "usage_end": "...Z"}
    }
  ],
  "notification_summary": {"status": "NONE|PENDING|SENT|ATTENTION_REQUIRED"},
  "receipt": {"url": "..."},
  "entitlements": {
    "entry_ticket_refs": [],
    "reservation_ref": null,
    "goods_item_refs": []
  }
}
```

- 明細は `line_no` 昇順。`target_ref` は `ENTRY` ではEntry Ticket Offeringの、`GOODS` ではGoodsの、`KARAOKE` ではKaraoke SlotのPublic Referenceとする（`SPEC-050` §16.4 の「もう一度購入する」は `target_ref` と `quantity` を使う）。`name` は購入時のSnapshot、`unit_price` と `subtotal` は `SPEC-100` §17 の `unit_amount`・`line_total_amount` とOrderの通貨とする。
- `slot` は `KARAOKE` の明細だけが値を持ち（`SPEC-100` §28 の `usage_start`・`usage_end`）、他の明細は `null` とする（`SPEC-050` §16.2・§18.4）。
- `outcome` は `API-ORD-001` と同じ対応とする。
- `receipt` は、Orderが `CONFIRMED` で、支払完了済み（`payment_completed_at` がある）のPayment BindingにReceipt URLがあり、そのURLが `SPEC-140` `SEC-PAY-017` の照合をすべて満たす場合だけ `{ "url": ... }` とし、それ以外は `null` とする（`UCR-180-008`）。
- `entitlements` は、Orderが `CONFIRMED` の場合だけ埋め、それ以外は `entry_ticket_refs: []`、`reservation_ref: null`、`goods_item_refs: []` とする（`BR-ORD-004`）。埋める場合、`entry_ticket_refs` は当該Orderの全Entry Ticket（Ticket Stateを問わない。明細の `line_no`、発行順）、`goods_item_refs` は全Goods Order Item（`line_no` 順）、`reservation_ref` はKaraoke Reservation（`KARAOKE_PURCHASE` 以外は `null`）のPublic Referenceとする。
- Internal ID、Stripe ID、宛先は返さない（`UCR-110-019`）。

`receipt.url`は取得可能な安全なStripe receipt情報だけ。`AWAITING_PAYMENT` pollingはOrder / Checkout / Ticket / Reservationを作成しない。

`REVIEW_REQUIRED`はHTTP 200のresource stateとしてreadできるが、`outcome=REVIEW_REQUIRED`としSuccess purchaseへ見せない。

`notification_summary` は `SPEC-120` §7.2の所有者向け射影であり、内部Notification Stateの追加ではない。通常はstatusだけを返す。通知サマリーだけの取得障害時はこのfieldをnullとし、Order本体／権利を安全に取得できる限り200を維持する（statusをNONE／SENTと推測しない）。通知本文・宛先・Provider情報は返さない。Order全体のOwner lookup／DB取得が失敗した場合は通常の404／503であり、この部分障害規約で認証・認可を回避しない。

Trace: `PAY-BRW-*`, `UF-XFN-001,003`, `PG-XFN-001`, `PG-MYP-003〜004`.

---

# Part VII — Stripe Webhook

## 32. Webhook route boundary

### API-WHK-001 — Receive Stripe webhook

- **Method:** `POST`
- **Path:** `/api/v1/webhooks/stripe`
- **Auth:** Neon Auth不要
- **Provider auth:** Stripe signature mandatory
- **Body:** raw bytes。JSON middlewareで先にconsume / reserializeしてはならない。
- **Size:** max 1 MiB

処理順:

1. raw body取得。
2. Stripe signature header取得。
3. configured endpoint secretで署名検証。`STRIPE_WEBHOOK_SECRET` で検証できなければ、`STRIPE_WEBHOOK_SECRET_PREVIOUS` が設定されている場合に限りそれで検証する（`SPEC-180` §30.2 `INF-PRV-005`、`SPEC-140` §46.1）。previousで検証したrequestもtimestamp toleranceと手順6のdedupeを省かない（`SPEC-140` `SEC-KEY-007`）。どちらで検証したかは `SPEC-160` §30 の `signature_secret_slot` に記録する。
4. invalid signatureは`400 WEBHOOK_SIGNATURE_INVALID`。Receiptを正規Eventとして作らない。
5. 署名検証の成功の後、次のいずれかに当たる場合も `400 WEBHOOK_SIGNATURE_INVALID`（§21）とする。Webhook Receiptを作らず、`app.webhook_receipts` を含むBusiness Databaseを読み書きせず、Review boundaryへ送らない（`SPEC-140` `SEC-PAY-011`・`SEC-PAY-012`、`SPEC-070` `PAY-WHK-015`）。
   - payloadをJSONとして読めない
   - Eventがprovider eventの形（Event ID、`object=event`、type、created、booleanの `livemode`、`data.object`）を満たさない
   - トップレベルの `account` が欠落・nullのいずれでもない（`SPEC-070` §8。値の形を問わない）
   - `livemode` が当該環境のStripe modeと一致しない（`SPEC-180` §8.1・§30。`production` は `true`、`staging`・`development`・`test` は `false`）

   上の箇条を上から順に評価し、最初に当たった条件だけで拒否する。`SPEC-160` `OBS-SEC-012` の本eventも、その条件の値で1件だけ出力する。
6. verified Stripe Event IDで `app.webhook_receipts` をresolveする。Receiptがなければ `RECEIVED` で作り、作ったrequestは手順11以降を行う。一意制約（`stripe_event_id`）の競合に負けたrequestは、既存のReceiptを読み直して手順7〜10で判定する（§21 の既知の一意制約の競合。500にしない）。
7. `PROCESSED/IGNORED`ならBusiness effectを再実行せず200。
8. `REVIEW_REQUIRED` なら業務処理をせず200（§32.2。修復は `SPEC-150` §42 の照合）。
9. `RECEIVED`（処理中、または処理していたprocessが途中で停止した）なら、業務処理を重ねて開始しない（`SPEC-070` `PAY-WHK-008`、`PAY-IDM-003`）。次の条件付き更新を1文のtransactionで行う。

   ```sql
   UPDATE app.webhook_receipts
      SET updated_at = transaction_timestamp()
    WHERE stripe_event_id = $1
      AND processing_state = 'RECEIVED'
      AND updated_at <= transaction_timestamp() - interval '8 seconds'
   ```

   8秒は `SPEC-150` §9 のStripe Webhook handler hard deadlineである。1行を更新したrequestだけが処理を引き継ぎ、同じEvent / Business Causeとして手順11以降を行う。0行のrequest（最後の更新から8秒を過ぎていない、または並行する引き継ぎに負けた）は業務処理をせず `503 TEMPORARY_UNAVAILABLE`（retryable）とし、Receiptを変えない。引き継ぎは `processing_state` を変えない。引き継ぎにはReceiptの `updated_at` の読取りと条件付き更新が要る（`app_api_runtime` の権限は `SPEC-180` §22.2 の「Business APIに必要なSELECT / INSERT / UPDATE」に当たる）。引き継ぎはBusiness Cause単位の冪等性（`SPEC-070` `PAY-WHK-009`、`PAY-IDM-004`、§32.1）を置き換えない。
10. `FAILED_RETRYABLE`は同Event / Business Causeとしてreprocess。
11. Payment BindingをStripe Session ID等のserver-side relationから解決。解決できない場合は `SPEC-150` `REL-WHK-010`（Stripeを照会せず、Caseを作らず、`checkout.session.completed` はReceipt `REVIEW_REQUIRED`、`checkout.session.expired` は `IGNORED`）とする。
12. metadata/client referenceはcross-checkのみ。`checkout.session.completed` の照合は、手順13で取り直したSessionの `client_reference_id`・`metadata.order_ref`・`metadata.checkout_attempt_ref` で行い、不一致（値がない場合を含む）は `SPEC-150` `REL-PAY-018` の `SESSION_CORRELATION_MISMATCH` とする。
13. current Stripe authorityをserver-to-serverで必要に応じ再取得し、event orderingを信用しない。支払成功のEventでは、Checkout SessionのPaymentIntentと、その `latest_charge` のChargeも取得する（Sessionの取得で `payment_intent.latest_charge` を展開する。`SPEC-070` `PAY-CFM-015`、`UCR-070-004`）。
14. amount/currency/payment timeを検証（environmentは手順5で確認済み）。`SPEC-070` §19 の11（同じPaymentが別のOrderに使われていない）と12（Allocation / Hold / Domain precondition）と、4のうちOrderのPurposeは、ここでは確かめず、確定を止めない。手順15のtransactionがlockの後に確かめる（`SPEC-070` `PAY-WHK-017`、`SPEC-150` `REL-PAY-017`）。`mode`・金額・通貨の不一致とPayment Bindingの非activeは `SPEC-150` `REL-PAY-018` の表の `condition` とし、手順15を呼ばずにReview記録のtransactionで記録する。表の判定は手順15のPaymentIntent・Chargeの確認（`SPEC-070` `PAY-CFM-015` の一時失敗）より先に行い、両方が成り立つ場合も表に従う。取り直したSessionが `complete`・`paid` でなければ確定へ進まず、Receiptを `FAILED_RETRYABLE` にする。
15. PurposeごとのBusiness Confirmation transactionを実行。手順13で得たPaymentIntentのID、`latest_charge` のChargeのID・作成時刻・Receipt URLを渡し（PaymentIntentとChargeの `status` がともに `succeeded` でなければ確定へ進まない。`SPEC-070` `PAY-CFM-015`）、transactionはOrder `CONFIRMED` と同じtransactionでPayment Bindingに記録する（`SPEC-100` `DB-PAY-008`）。transactionはlockの後に前提（`SPEC-150` `REL-PAY-017`）を確かめ、成り立たなければ確定せず、Order・Case・Receiptを同条に従って記録する（Receiptは `REVIEW_REQUIRED`）。transactionがlockの後に非activeのPayment Bindingを読んで何も変えずに戻った場合は、OrderのStateによらずReceiptを `FAILED_RETRYABLE` にする（`SPEC-150` `REL-PAY-017`・`REL-PAY-018` の3）。そうでなく、lockの後にOrder `PREPARED` または終端のStateを読んで何も変えずに戻った場合は、同じEventの処理で `SPEC-150` `REL-PAY-018` のReview記録のtransactionを行う（Receiptは `REVIEW_REQUIRED`）。`checkout.session.expired` は手順15の確定を行わず、`SPEC-070` §20 と `SPEC-150` `REL-PAY-019` に従う。
16. Receipt processing resultをDomain transactionと矛盾しない形で確定する。確定（`PROCESSED`・`IGNORED`・`FAILED_RETRYABLE`・`REVIEW_REQUIRED` への更新。`SPEC-150` `REL-WHK-004` の一時失敗による保存と、§9 のhard deadlineを過ぎた後の保存を含む）は、そのrequestが手順6でReceiptを作ったとき、手順9で引き継いだとき、または手順10で読んだときの `processing_state` と `updated_at` をともに条件とする条件付き更新で行う。結果の他の列も同じ文で更新する。

   ```sql
   UPDATE app.webhook_receipts
      SET processing_state = $2,
          updated_at = transaction_timestamp()
    WHERE stripe_event_id = $1
      AND processing_state = $3
      AND updated_at = $4
   ```

   `$3`・`$4` は、作成・引き継ぎの文の `RETURNING`、または手順6の読取りで得た値とし、`updated_at` はPostgreSQLの精度（マイクロ秒）のまま比較する（ミリ秒へ丸めると一致しない）。Domainの変更（手順15のBusiness Confirmation、Consistency Review Case等）を伴う確定は、その変更と同じtransactionの中で行う。0行のrequestは、別のrequestまたはworkerが処理を引き継いだか結果を確定したので、そのtransactionをROLLBACKし、Receiptを変えずに `503 TEMPORARY_UNAVAILABLE`（retryable）とする。ただし、hard deadline（`SPEC-150` §9）で応答を返した後に残った処理は、応答を返さず、ROLLBACKしてReceiptを変えないだけとする（応答は期限内の5xxで終わっている）。同じ条件付き更新は、`SPEC-150` §27 の内部retryと §42 の照合workerが `FAILED_RETRYABLE` のReceiptを再処理して結果を確定するときにも使う（`SPEC-150` `REL-WHK-004`）。workerの `$3`・`$4` は、そのjobが処理の始めに読んだ値とする。0行のworkerは、Domainの変更をROLLBACKし、Receiptを変えず、そのjobのretryを予約しない（Receiptの現在の状態に従う）。これにより、引き継がれたrequestや古いworkerの遅れた確定は、先に確定した結果を上書きしない（`SPEC-070` `PAY-IDM-003`）。Business Cause単位の冪等性は業務効果の重複を防ぐが、Receiptの状態の逆行は防がないため、この条件を省かない。

**Rate limit:** 手順1〜4（署名検証まで）の前には、webhook source IPごとのburst / sustained ruleだけを評価する（段階1）。`stripe_webhook` のglobal rule（3,000/分）は、手順3の署名検証が成功した後、手順5の確認と手順6（`app.webhook_receipts` のdedupe。DB access）の前に評価する（段階2、`SPEC-140` `SEC-ABU-030`）。手順5で拒否されるrequestは署名検証に成功しているので、global counterを消費する。無効署名（手順4）のrequestはglobal counterを消費せず、超過時は `429 RATE_LIMIT_EXCEEDED` を返してReceiptを作らない。

**応答:** 本routeの応答は §19 / §20 のenvelopeを使う。成功（§32.2のHTTP 200の行）のbodyは `{"data":{},"meta":{"request_id":"<uuid>"}}` とし、`data` に処理結果・Event・Receiptの情報を入れない。errorの `details` は `null` とする。Receiptの作成・読取り・更新がDBの一時障害（接続、timeout、§50 の `57014` を含む）で完了しない場合は `503 DATABASE_TEMPORARY_FAILURE`（retryable。`SPEC-150` `REL-WHK-003`）とし、Receiptを正規に処理済みとして扱わない。`FAILED_RETRYABLE` の `500`（§32.2）は `INTERNAL_ERROR`、`retryable: true` とする（§21）。

### 32.1 Business Confirmation transaction

- Entry: Order → Allocation → Offering locks; Allocation `HELD -> COMMITTED`; Ticket `(order_item, issuance_ordinal)` unique; Order → `CONFIRMED`。
- Karaoke: Order → Hold → Slot locks; Hold `ACTIVE -> COMMITTED`; Reservation order-item/slot/hold uniqueness; Slot `SOLD`; Karaoke Ticket reservation unique; Order → `CONFIRMED`。
- Goods: Order → Allocation → Inventory → Goods Order Item; Allocation commit; Goods Order Item `PENDING_PAYMENT -> FULFILLABLE`; Handoff 1:1作成; Order → `CONFIRMED`。

全て`READ COMMITTED` + explicit locks + conditional update + DB unique/check fallback。

各transactionは、lockの後、状態を変える前に `SPEC-150` `REL-PAY-017` の前提を確かめ、Order `CONFIRMED` と同じtransactionで確定の根拠のPayment Bindingに成功Paymentとのcorrelationを記録する（`SPEC-070` `PAY-CFM-015`、`SPEC-100` `DB-PAY-008`）。Webhook（本route、`SPEC-150` §27 の内部retry、§42 の照合worker）、`SPEC-150` §42 の照合、`API-ADM-REC-004` は、同じtransactionを同じ入力（確定の前にStripeから取り直した値）で呼ぶ。

### 32.2 Webhook processing result / HTTP result

| Processing result | HTTP | Provider retry |
|---|---:|---|
| `PROCESSED` | 200 | 不要 |
| `IGNORED` | 200 | 不要 |
| duplicate processed/ignored | 200 | 不要 |
| `FAILED_RETRYABLE` | 500 | Stripe retryを促す |
| `REVIEW_REQUIRED` | 200 | 同じEvent再送だけで自動解決を期待しない |
| duplicate review_required（手順8） | 200 | 同じEvent再送だけで自動解決を期待しない |
| duplicate received（手順9の条件付き更新が0行） | 503 `TEMPORARY_UNAVAILABLE` | Stripe retryを促す |
| duplicate received（手順9で引き継いだ） | 引き継いだ処理の結果の行 | 同左 |
| 処理を引き継がれた後の確定（手順16の条件付き更新が0行。応答を返す前の場合） | 503 `TEMPORARY_UNAVAILABLE` | Stripe retryを促す。Receiptは引き継いだrequestの結果のまま |
| 署名の欠落・不正・tolerance外、署名検証の成功の後の拒否（手順4・5） | 400 `WEBHOOK_SIGNATURE_INVALID` | Receiptを作らない。2xxでないためProviderは再送しうるが、構成を直すまで同じ結果になる |
| Receiptを作成・読取り・更新できないDBの一時障害 | 503 `DATABASE_TEMPORARY_FAILURE` | Stripe retryを促す |

表のHTTPの列の応答のbodyは §32 の **応答** のとおりとする。

`REVIEW_REQUIRED`でProvider retryを無限に誘発しない。内部Consistency Reviewを永続化し運用へ接続する。

Trace: `PAY-WHK-*`, `PAY-CFM-*`, `DB-PAY-005`, `DB-PAY-008`, `REL-PAY-017`, `REL-PAY-018`, `REL-PAY-019`, `REL-WHK-010`, `REL-REC-022`, `app.webhook_receipts`, `INV-010-02,07,10`, `SEC-PAY-007`, `SEC-PAY-011`, `SEC-PAY-012`.

---

# Part VIII — Entry Ticket / QR

## 33. Owner Entry Ticket endpoints

### API-TKT-001 — Entry Ticket list

`GET /api/v1/self/entry-tickets`

Capability `tickets.self.read`。Profile relationをquery条件へ含む。

- 対象は、検証済みPrincipalのBusiness ProfileがOwner（`SPEC-030` `BR-TKT-008`）で、Orderが `CONFIRMED` のEntry Ticketとする。Ticket Stateを問わず対象の全件を返す（`BR-TKT-007`、`SPEC-050` §18.5）。Owner条件とOrder Stateの条件は同じqueryの条件に含める（`SPEC-100` `DB-SEC-001`）。
- Queryは §12 の `limit` と `cursor` だけとし、他のquery parameterは `400 VALIDATION_FAILED` とする。sortは §12 のOwner Entry Ticket list（`issued_at DESC, public_ref DESC`）。
- cursorは §12 `API-QRY-005` に加え、本人のBusiness Profileに結び付けて署名する。別のBusiness Profileへ発行されたcursorは署名の不一致として `400 VALIDATION_FAILED`（`details: null`）とする。
- `data` は §12 の `{ items, page }` とし、itemは次の形とする。

```json
{
  "ticket_ref": "uuid",
  "state": "VALID|USED|CANCELED|EXPIRED",
  "offering": {"offering_ref": "uuid", "name": "購入時の名前"},
  "order_ref": "uuid",
  "issued_at": "YYYY-MM-DDTHH:mm:ss.sssZ"
}
```

- `state` はBusiness DatabaseのEntry Ticket State（`SPEC-100` §24）をそのまま返し、時刻から別のStateを導かない（受付の可否は `SPEC-080` のCheck-inが判定する）。`SPEC-050` §18.6 の「受付に使用できるかどうか」は、Clientが `API-TKT-002` の `state` と `check_in` から表示し、`state` が `VALID` で `check_in` が `null` の場合だけ使用可能とする（`VALID` でCheck-inがあるTicketは、Check-inが `SPEC-080` `TQR-REC-006` により成立しないため、使用可能と表示せず、QRを受付可能として見せない）。
- `offering.offering_ref` は `SPEC-100` §24 の経路（Ticket → 同じ `order_item_id` のEntry Allocation → source Order Itemの `entry_offering_id`）で解いたEntry Ticket OfferingのPublic Referenceとし、`offering.name` は当該Order Itemの `item_name_snapshot`（`API-ORD-003` の明細の `name` と同じ購入時のSnapshot）とする。
- `order_ref` はTicketのOrderのPublic Reference、`issued_at` は `app.entry_tickets.issued_at`（§10）とする。

### API-TKT-002 — Entry Ticket detail

`GET /api/v1/self/entry-tickets/{ticket_ref}`

Capability `tickets.self.read`。owner-safe Ticket lookup。

- 対象の条件は `API-TKT-001` と同じとする。存在しないTicket、別OwnerのTicket、Orderが `CONFIRMED` でないTicketは、同じ `404 RESOURCE_NOT_FOUND` とする（§22、`BR-TKT-007`）。`ticket_ref` は §9 に従う。query parameterは読まず、未知のquery parameterがあっても応答を変えない。
- `data` は `API-TKT-001` のitemに `check_in` を加えたものとする。`check_in` は、当該TicketのEntry Check-in（`SPEC-100` §26）があれば `{ "checked_in_at": "...Z" }`、なければ `null` とする（§39 の `check_in` と同じ形）。Ticket Stateによらず、Check-inの行の有無で決める。
- Ticket StateとCheck-inの不整合（`SPEC-080` §43。例: `USED` でCheck-inがない、`VALID` でCheck-inがある）があっても、本Operationは保存値をそのまま返し、`500` にせず、Caseを作らず、Stateを変えない（読取りだけ）。不整合のTicketの表示は `SPEC-050` §18.6 に従う（`VALID` でCheck-inがあれば使用可能と表示しない）。不整合の検出とConsistency Reviewへの追跡（`SPEC-080` `TQR-REC-005`）は、Check-inの経路（`TQR-OUT-005`、`TQR-REC-006`）と `SPEC-150` §42 の照合（Ticket / Check-in consistency。`REL-TQR-010`）が行う。

`API-TKT-001`・`002` は、時刻由来のexpirationを評価しない。`SPEC-080` §15 の手順6は `PG-MYP-006`（`API-TKT-002` の表示）にも及ぶが、Entryの入場権有効期間を定める規則がない（`SPEC-080` §33 は期間が設定される場合の扱いだけを定める。Offeringの `checkin_opens_at`・`checkin_closes_at`〔`SPEC-100` §15.1〕は受付期間であり、これを入場権有効期間とする規則はなく、`SPEC-100` §24 の `valid_from`・`valid_until` に値を設定する規則もない）ため、評価するものがない。入場権有効期間を定めるときに、`API-TKT-001`〜`003` の扱いを合わせて見直す。

`API-TKT-001`・`002` は、issuance ordinal（`SPEC-100` §24）とそれから導ける番号、Internal ID、Owner・Staff・Role Assignmentの識別子、`valid_from`・`valid_until`、QR payload・token、Stripe ID、Eventの情報を返さない（§55、`UCR-110-034`）。

### API-TKT-003 — Entry QR display / provisioning

- **Method:** `GET`
- **Path:** `/api/v1/self/entry-tickets/{ticket_ref}/qr`
- **Auth:** Capability `tickets.self.read`。owner-safe Ticket lookup。
- **Precondition:** Ticket `VALID` で、当該TicketのEntry Check-in（`SPEC-100` §26）がない。
- **DB:** Active QR Tokenがあれば再利用し、なければBusiness Cause `(Ticket, initial-active-token)`（`SPEC-080` `TQR-TOK-010`）で1件だけ発行する。active partial unique `ux_qr_tokens_entry_active` が最後の防御である（`SPEC-150` `REL-TQR-001`）。
- **Token:** keyed digest lookup + protected material。Clientへ返すのはQR payloadのみ。
- **Response:** `{ ticket_ref, qr_payload: "r39x1.ent.<43>", state:"VALID" }`
- **Logs:** qr_payload / raw token / 復号した材料 / HMACの入力を、log・error・Caseへ出さない（`SPEC-150` `REL-TQR-011`）。

対象とrequest:

- 対象の条件は `API-TKT-001` と同じとする。存在しないTicket、別OwnerのTicket、Orderが `CONFIRMED` でないTicketは、同じ `404 RESOURCE_NOT_FOUND` とする（§22、`BR-TKT-007`、`TQR-TKT-002`）。`ticket_ref` は §9 に従う。query parameterは読まず、未知のquery parameterがあっても応答を変えない。`Idempotency-Key` は受けない（§18 の対象でない。§52）。
- 応答（errorを含む）は `SPEC-140` `SEC-WEB-009` のcache headerを付ける。
- 時刻由来のexpirationは評価しない（`API-TKT-001`・`002` の後の段落と同じ理由）。

判定は次の順とし、先に当たったものを返す。errorの `details` は、2・3・4では `null` とする。

1. Ticketのowner-safeな取得（404）と、その後のRate Limitの段階3（§24.1、`API-RLC-007`。参照は `ticket_ref`）。段階3の後に、Owner・OrderのState・Ticket State・Check-in・Active QR Tokenを1つの文で、現在の値で読み直す。
2. Ticket Stateが `USED` / `CANCELED` / `EXPIRED`: `409 STATE_CONFLICT`。Active QR Tokenが残っていても返さない（`TQR-DSP-005`）。終端のStateとCheck-inの不整合（`USED` でCheck-inがない等）でも同じとする。
3. Ticket Stateが `VALID` でCheck-inがある（`SPEC-080` §43）: QRを返さず、発行もせず、`409 CONSISTENCY_REVIEW_REQUIRED` とする。Stateを変えず、Caseを作らない。追跡（`TQR-REC-005`）は `API-TKT-002` と同じく、Check-inの経路（`TQR-OUT-005`、`TQR-REC-006`）と `SPEC-150` §42 の照合（`REL-TQR-010`）が行う。観測は `SPEC-160` §26 の `ticket.consistency_check.completed`（`failure_class=CONSISTENCY_FAILURE`）で行う。
4. Active QR Tokenがあり、それを復元できない: 新しいTokenを発行せず（`REL-TQR-007`）、次のとおりとする。どちらも `SPEC-160` §22.2 の `security.fail_closed.triggered`（`control_category=qr_key`。`failure_class` は `SPEC-150` §30）を出す。
   - 読取りを許可したkey version（`SPEC-150` `REL-TQR-005`）の行で、AEADの認証に失敗した、保護された材料の形が正しくない、または復元したpayloadのlookup digestが行の値と一致しない: `SPEC-150` `REL-REC-023` のCaseをcommitしてから `409 CONSISTENCY_REVIEW_REQUIRED`。
   - 行のkey versionが、読取りを許可したversionにない: 鍵の設定またはkey migrationの未完了であり、Ticketの不整合と断定しない。`503 TEMPORARY_UNAVAILABLE` とし、Caseを作らない。追跡は `SPEC-150` §42 の「QR key-version migration incomplete」の照合が行う。
   - Caseを記録するtransactionで読み直した結果（INSERTの前と後のどちらでも）、起票しなかった場合（`REL-REC-023`）は、その読み直した値で1回だけ、次の順に答える。対象でなくなっていれば `404`、Ticketが2・3の状態になっていれば2・3の応答、Active QR Tokenがなくなっていれば `503 DATABASE_TEMPORARY_FAILURE`（再要求が1からやり直す）、key versionが許可したversionになければ上と同じ `503 TEMPORARY_UNAVAILABLE`、復元できればそのpayloadを返す。別の復元できないTokenに替わっていた場合は、`REL-REC-023` に従いそのTokenについて1回だけ記録をやり直し、Caseをcommitしてから `409 CONSISTENCY_REVIEW_REQUIRED`、やり直しの間にさらに別の復元できないTokenに替わっていれば、Caseを作らず `503 DATABASE_TEMPORARY_FAILURE` とする。
5. Active QR Tokenがなければ発行する。同時に発行した要求は同じTokenへ収束する。発行のtransactionの中で、INSERTの後に（競合に負けて何も書かなかった場合と、やり直した場合を含む）、Owner・OrderのState・Ticket State・Check-in・Active QR Tokenを別の1つの文で読み直し、その値に1〜4と同じ順の判定を当てはめる。対象でなくなっていれば `404`、Ticketが2・3の状態なら2・3の応答とし、自分のINSERTがあればrollbackする。どちらでもなければ、読み直したTokenを4で検査し、復元できればそのpayloadを返す。競合に負けたのにActive QR Tokenを読めない場合（その間に失効した場合）は、新しいtransactionで1回だけやり直し、それでもなければ `503 DATABASE_TEMPORARY_FAILURE` とする。
6. 乱数源の失敗で発行できない場合は、何も書かず `503 TEMPORARY_UNAVAILABLE` とする（`TQR-TOK-011`。OrderとTicketを変えない）。DBの一時失敗は §50・§51 に従い `503 DATABASE_TEMPORARY_FAILURE` とする。発行の `COMMIT` の結果が不明な場合は、新しい接続でOwner・OrderのState・Ticket State・Check-in・Active QR Tokenを1つの文で1回だけ読み直し、その現在の値に1〜4と同じ順の判定を当てはめる（Rate Limitの段階3は数え直さない）。対象でなくなっていれば `404`、Ticketが2・3の状態なら2・3の応答（`COMMIT` の後にCheck-inが成立しても、Active QR Tokenは残りうる。`TQR-DSP-005`）、Active QR Tokenを復元できない、またはkey versionが許可したversionになければ4の応答とし、どれにも当たらなければそのTokenを返す。Active QR Tokenがなければ、または読めなければ、同じ要求の中で発行をやり直さず `503 DATABASE_TEMPORARY_FAILURE` とする（再要求は同じBusiness Causeで収束する。`SPEC-150` `REL-DB-006`〜`008`）。

payloadは、Tokenがcommitされていることを確かめた後にだけ返す。応答にkey version、digest、Internal ID、Check-inの情報を含めない（§55）。

Trace: `TQR-TKT-*`, `TQR-TOK-*`, `TQR-DSP-*`, `TQR-REC-005`, `DB-TQR-*`, `ux_qr_tokens_entry_active`, `REL-TQR-001`, `REL-TQR-007`, `REL-REC-023`.

---

# Part IX — Karaoke Owner API

## 34. Reservation endpoints

### API-KRK-SELF-001 — Reservation list

`GET /api/v1/self/karaoke-reservations`

Capability `karaoke.self.read`; owner relation。

### API-KRK-SELF-002 — Reservation detail

`GET /api/v1/self/karaoke-reservations/{reservation_ref}`

Response: reservation ref/state, usage `[usage_start, usage_end)`, Slot ref, Ticket ref if issued, cancellation result if applicable。`cycle_end`はCustomer利用時間として表示しない。

### API-KRK-SELF-003 — Karaoke QR

`GET /api/v1/self/karaoke-reservations/{reservation_ref}/qr`

- owner-safe Reservation + Ticket lookup
- Reservation `CONFIRMED`, Ticket `VALID`
- Active Karaoke Token initial provisioning with `ux_qr_tokens_karaoke_active`
- payload `r39x1.krk.<43>`
- Ticket expiration cutoff=`usage_end`

### Reservation cancellation boundary（HTTP operationなし）

Customer自己取消Capabilityは `SPEC-090 KRK-CAN-001` で追加されていないため、**self cancellation endpointを定義しない**。したがって本節にOperation IDを割り当てず、self cancellation operationは存在しない。Administrator / authorized Recoveryのみsection 43の明示operationを使用する。Staff preview / Admin HandoffのOperation ID inventoryは §41 / §48.4 を参照する。

---

# Part X — Goods Owner API

## 35. Goods purchase resource

### API-GDS-SELF-001 — Goods Order Item list

`GET /api/v1/self/goods-order-items`

Capability `goods.self.read`; owner-safe。

### API-GDS-SELF-002 — Goods Order Item detail

`GET /api/v1/self/goods-order-items/{goods_item_ref}`

Response:

```json
{
  "goods_item_ref":"uuid",
  "state":"PENDING_PAYMENT|FULFILLABLE|CANCELED",
  "goods": {"goods_ref":"uuid","name":"..."},
  "quantity":1,
  "unit_price":{"amount":"...","currency":"JPY"},
  "handoff": {"state":"PENDING|COMPLETED|VOID","completed_at":null}
}
```

`PENDING_PAYMENT`を受け渡し可能として表示しない。

---

# Part XI — Staff Check-in / Handoff

## 36. QR input validation

Request body:

```json
{
  "qr_payload": "r39x1.ent.<43-char-token>"
}
```

Zod boundary:

- string length <= 128
- exact ASCII format
- version=`r39x1`
- purpose=`ent` or `krk`
- token=`[A-Za-z0-9_-]{43}`

Raw tokenはerror details / log / analyticsへ出さない。lookup前にpurposeをparseするが、purpose marker単独をTicket type authorityにしない。

## 37. Entry Check-in

### API-STF-CHK-001

- **Method:** `POST`
- **Path:** `/api/v1/staff/check-ins/entry`
- **Auth:** verified Identity + active `STAFF`
- **Capability:** `entry_checkin.execute`
- **Body:** QR payload
- **Transaction:** Staff Role Assignment `FOR SHARE`; Entry Ticket `FOR UPDATE`; conditional `VALID -> USED`; Entry Check-in insert; Ticket unique Check-in constraint; 成功のAudit insert（`SPEC-160` §36.1）。

処理順:

1. Identity verification
2. STAFF role lookup
3. capability evaluation
4. QR format、payloadのpurpose（`ent`）
5. keyed digest lookup
6. Token relationのpurpose + Entry Ticket type
7. Token lifecycle
8. Ticket current state（終端の結果はここで返してよい。`SPEC-100` §26）
9. Ticket row `FOR UPDATE`
10. 別の文でToken・Ticket State・Check-in・入場権有効期間・受付期間を再検証
11. `VALID -> USED`
12. Check-in insertと成功のAudit insert
13. commit
14. outcome

- 複数の条件が成り立つ場合の優先順位は `SPEC-080` §21、受付期間は同 `TQR-CHK-017`〜`019` とする。
- 保存されたtoken materialは復元しない（`SPEC-080` §42）。
- 手順2のRoleは、業務transactionの中で、Tokenを読む前に `FOR SHARE` を取って再確認する。activeな `STAFF` でなくなっていれば `AUTHORIZATION_DENIED` とし、Tokenを読まない。この拒否もCapabilityの拒否として記録する（`SPEC-160` §36.3）。
- Ticket StateとCheck-inの不整合では、`SPEC-150` `REL-REC-024` のCaseをcommitしてから `CONSISTENCY_REVIEW_REQUIRED` を返す。
- `PRIVILEGED_OPERATION` のAuditは、成立したCheck-inだけに書く（`SPEC-160` §37）。

## 38. Karaoke Check-in

### API-STF-CHK-002

`POST /api/v1/staff/check-ins/karaoke`

Capability `karaoke_checkin.execute`。

処理順は §37 の手順1〜14と同じ並びとし、次の手順は、§37 の内容の代わりに右の内容で行う（§37 の内容に加えて行うのではない）。表にない手順は §37 のとおりとする。

| §37 の手順 | Karaokeでの内容 |
|---|---|
| 3 | `karaoke_checkin.execute` のcapability evaluation |
| 4 | QR format、payloadのpurpose（`krk`） |
| 6 | Token relationのpurpose（`KARAOKE`）+ Karaoke Ticket type |
| 8 | Karaoke Ticketのcurrent state |
| 9 | Karaoke Ticket row `FOR UPDATE` → Reservation row |
| 10 | Token・Ticket State・Check-in・Reservation（`CONFIRMED`）・利用時間の条件を再検証 |
| 11 | Karaoke Ticketの `VALID -> USED` |
| 12 | Karaoke Check-in insertと成功のAudit insert（`SPEC-160` §36.1） |

- 利用時間の条件: current instant ∈ `[usage_start - 10m, usage_end)`
- cutoff=`usage_end`
- cancellation / check-in raceはTicket rowを最初にlockして直列化

§37 の処理順の中と下の規則のうち、lockの前に終端の結果を返すこと（手順8）、複数の条件の優先順位（`SPEC-080` §21）、token materialを復元しないこと、不整合のCase（`SPEC-150` `REL-REC-024`）、Auditの範囲（`SPEC-160` §37）は、Entryだけの規則である。Karaokeでの扱いは、本Operationを実装する前に定める（`UCR-080-001`）。入場権有効期間とEntry受付期間（`SPEC-080` `TQR-CHK-017`）はKaraokeに適用しない。

## 39. Canonical Check-in response

HTTP bodyは**常にCanonical outcome名をrenameせず**返す。

```json
{
  "data": {
    "outcome": "CHECKED_IN",
    "ticket": {
      "ticket_ref": "uuid",
      "type": "ENTRY"
    },
    "check_in": {
      "checked_in_at": "...Z"
    }
  }
}
```

Outcome mapping:

| Outcome | HTTP | Mutation |
|---|---:|---|
| `CHECKED_IN` | 200 | 初回commit |
| `ALREADY_USED` | 200 | なし。既存Check-in summary |
| `MALFORMED_QR` | 400 | なし |
| `UNKNOWN_TOKEN` | 404 | なし |
| `WRONG_PURPOSE` | 422 | なし |
| `TOKEN_REVOKED` | 410 | なし |
| `TICKET_CANCELED` | 409 | なし |
| `TICKET_EXPIRED` | 410 | Check-inなし |
| `RESERVATION_CANCELED` | 409 | なし |
| `OUTSIDE_CHECKIN_WINDOW` | 422 | なし |
| `AUTHENTICATION_FAILED` | 401 | なし |
| `AUTHORIZATION_DENIED` | 403 | なし |
| `TEMPORARY_UNAVAILABLE` | 503 | なし |
| `CONSISTENCY_REVIEW_REQUIRED` | 409 | なし |

`ALREADY_USED`はHTTP 200だが`outcome`を必ず保持し、2回目の成功として`CHECKED_IN`へ変換しない。

Known response loss retryはTicket `USED` + exactly one Check-inを再取得して`ALREADY_USED`を返す。

Entry Check-inで `COMMIT` の結果が不明な場合の、同じ要求の中の照合とoutcomeは `SPEC-080` `TQR-OUT-008` に従う。

## 40. Staff Goods Handoff

### API-STF-GDS-002 — Resolve Goods Handoff target (preview)

- **Method:** `GET`
- **Path:** `/api/v1/staff/goods-handoffs/{goods_item_ref}`
- **Auth:** verified Identity + active `STAFF`
- **Capability:** `goods_handoff.execute`
- **Lookup:** `goods_item_ref` = Goods Order Item Public Reference。Internal ID / Email / Customer指定検索を行わない（`AR-ROLE-015`）。
- **Transaction:** read only
- **Response 200:** `goods_item_ref`（uuid, non-null）, `goods_name`（text, non-null）, `quantity`（integer > 0, non-null）, `goods_order_item_state`（`PENDING_PAYMENT|FULFILLABLE|CANCELED`, non-null）, `handoff_ref`（uuid, non-null）, `handoff_state`（`PENDING|COMPLETED|VOID`, non-null）, `customer_profile_ref`（uuid, non-null; `app.goods_order_items.customer_profile_id` → `app.business_profiles.public_ref`）。raw Email、Internal ID、raw QR token、Customer全Order履歴、unrelated Ticket / Karaoke / Goods履歴を返さない。
- **Purpose:** mutation前の対象確認。本readはcompletionを成立させず、confirmationの代替ではない。rate limit classは `self_read` であり、完了用の `goods_handoff` のGoods Item枠を消費しない（§56.1 `API-RLC-005`）。
- **404:** unknown ref。候補検索へfallbackしない。
- **Trace:** `FR-STF-*`, `FR-GDS-014〜015`, `PG-STF-006`, `AR-ROLE-015`, `STF-GDS-005`, `SPEC-130 §49.1`.

### API-STF-GDS-001 — Complete Goods Handoff

- **Method:** `POST`
- **Path:** `/api/v1/staff/goods-handoffs/{goods_item_ref}/complete`
- **Capability:** `goods_handoff.execute`
- **DB:** Goods Order Item → Handoff `FOR UPDATE`; precondition item=`FULFILLABLE`, handoff=`PENDING`; conditional `PENDING -> COMPLETED`。
- **Constraint:** one Handoff unique。
- **Replay:** already `COMPLETED`なら200 existing completion summary。2件目を作らない。
- **Conflict:** `VOID` / non-fulfillableは409。

本operationはStaffの通常completionであり、§48.4 `API-ADM-HOF-003` の `Administrative Handoff Completion` とCapability・Actor・audit contextを分離する（`AR-ROLE-013,015`, `STF-GDS-004`）。

---

# Part XII — Administrator API

## 41. Administrator read catalog

| Operation ID | Method / Path | Capability |
|---|---|---|
| `API-ADM-ORD-001` | `GET /admin/orders` | `orders.manage.read` |
| `API-ADM-ORD-002` | `GET /admin/orders/{order_ref}` | `orders.manage.read` |
| `API-ADM-TKT-001` | `GET /admin/entry-tickets` | `tickets.manage.read` |
| `API-ADM-TKT-002` | `GET /admin/entry-tickets/{ticket_ref}` | `tickets.manage.read` |
| `API-ADM-KRK-001` | `GET /admin/karaoke/reservations` | `karaoke_reservations.manage.read` |
| `API-ADM-KRK-002` | `GET /admin/karaoke/reservations/{reservation_ref}` | `karaoke_reservations.manage.read` |
| `API-ADM-KRK-008` | `GET /admin/karaoke/slots` | `karaoke_slots.manage` |
| `API-ADM-KRK-009` | `GET /admin/karaoke/slots/{slot_ref}` | `karaoke_slots.manage` |
| `API-ADM-KRK-010` | `GET /admin/karaoke/exclusive-scopes` | `karaoke_slots.manage` |
| `API-ADM-KRK-011` | `GET /admin/karaoke/exclusive-scopes/{scope_ref}` | `karaoke_slots.manage` |
| `API-ADM-ENT-SALES-001` | `GET /admin/entry-offerings` | `entry_sales.manage` |
| `API-ADM-ENT-SALES-002` | `GET /admin/entry-offerings/{offering_ref}` | `entry_sales.manage` |
| `API-ADM-KRK-SALES-001` | `GET /admin/karaoke/sales-configurations` | `karaoke_sales.manage` |
| `API-ADM-KRK-SALES-002` | `GET /admin/karaoke/sales-configurations/{sales_configuration_ref}` | `karaoke_sales.manage` |
| `API-ADM-GDS-001` | `GET /admin/goods/inventory` | `goods_inventory.manage` |
| `API-ADM-GDS-002` | `GET /admin/goods` | `goods_inventory.manage` |
| `API-ADM-GDS-003` | `GET /admin/goods/{goods_ref}` | `goods_inventory.manage` |
| `API-ADM-HOF-001` | `GET /admin/goods-handoffs` | `goods_handoff.manage` |
| `API-ADM-HOF-002` | `GET /admin/goods-handoffs/{handoff_ref}` | `goods_handoff.manage` |
| `API-ADM-CNT-001` | `GET /admin/event` | `public_content.manage` |
| `API-ADM-CNT-003` | `GET /admin/faqs` | `public_content.manage` |
| `API-ADM-CNT-004` | `GET /admin/faqs/{faq_ref}` | `public_content.manage` |
| `API-ADM-CNT-009` | `GET /admin/announcements` | `public_content.manage` |
| `API-ADM-CNT-010` | `GET /admin/announcements/{announcement_ref}` | `public_content.manage` |
| `API-ADM-CNT-017` | `GET /admin/sponsor-logos` | `public_content.manage` |
| `API-ADM-CNT-018` | `GET /admin/sponsor-logos/{logo_ref}` | `public_content.manage` |
| `API-ADM-ROL-001` | `GET /admin/role-assignments` | `role_assignment.manage` |
| `API-ADM-REC-001` | `GET /admin/consistency-reviews` | `recovery.review` |
| `API-ADM-REC-002` | `GET /admin/consistency-reviews/{case_ref}` | `recovery.review` |

Admin responseもInternal PK、QR raw token、Stripe secretを返さない。必要なprovider referenceはallowlisted masked / public operational identifiersだけ。

Admin read operationはPublic Referenceだけをaddressable IDとして使用し、operation-specific CapabilityをRequestごとにServer-side再評価する。read Capabilityは対応するmutation Capabilityを含意しない（`AR-ROLE-017`）。

**API-ADM-READ-001:** 上表および §46〜§48 に列挙した全Admin method / pathは、それぞれexactly 1つのcanonical `API-*` Operation IDを持つ。1 routeに複数IDを付けず、1 IDを複数routeへ使い回さない。Log / Audit / MetricはこのIDをexactに使用する。

**API-ADM-READ-002:** Authoritative readはserver-side queryとして実行し、Public APIのpublished viewやClient cacheで代用してはならない。特に`DRAFT` / `ARCHIVED` content、Admin KPI / inventory counter、Slot / Scope current stateはAdmin read operationだけが返す。

**API-ADM-READ-003:** 各Admin listのqueryは §48.3 の対応schemaを使用する。`API-ADM-ORD-001`→`orderListQuery`, `API-ADM-TKT-001`→`entryTicketListQuery`, `API-ADM-KRK-001`→`karaokeReservationListQuery`, `API-ADM-KRK-008`→`karaokeSlotListQuery`, `API-ADM-GDS-002`→`goodsListQuery`, `API-ADM-HOF-001`→`goodsHandoffListQuery`, `API-ADM-ROL-001`→`roleAssignmentListQuery`, `API-ADM-REC-001`→`consistencyReviewListQuery`, `API-ADM-CNT-003`→`faqListQuery`, `API-ADM-CNT-009`→`announcementListQuery`, `API-ADM-ENT-SALES-001`→`entryOfferingListQuery`, `API-ADM-KRK-SALES-001`→`karaokeSalesConfigListQuery`。

Logo一覧のquery mappingは `API-ADM-CNT-017` → §48.3.13 `sponsorLogoListQuery`。Logo mutationの完全なOperation／path／schema inventoryは§47.1（`API-ADM-CNT-019〜021`）を正とし、他のContent mutationと同じOperation ID網羅・認可・Audit規則を適用する。

**API-ADM-READ-004（Public Contentの管理と保存値の不整合）:** `UCR-110-031`。Public Contentの管理Operation（`API-ADM-CNT-001`〜`021`）は、次の1・2の場合に、そのOperationの応答全体を `500 INTERNAL_ERROR`（`retryable: false`、`details: null`）とする（§21 の「予期しない内部失敗」）。公開read（`API-PUB-READ-006`）の `503 TEMPORARY_UNAVAILABLE` は変更しない。

1. DBから読んだ行が、そのOperationの応答schema（§16、`SPEC-190` `DEV-API-003`）を満たさない場合。応答schemaは形と不変条件だけを検査する。すなわち、fieldの型、必須かnullableか、Public Reference（`event_ref`・`faq_ref`・`announcement_ref`・`logo_ref`）が §9 のcanonical UUIDであること（nil UUID・max UUIDを含めない）、`state` が `DRAFT`・`PUBLISHED`・`ARCHIVED` のいずれかであること、時刻が有限で §10 の形式で表せること（`infinity`・`-infinity` と年0001〜9999の外を含めない）、`PUBLISHED` の行の `published_at` がnullでないこと、`sort_order` が0〜2147483647であること、Sponsor Logoの `image_url`・`link_url` が、`SPEC-140` `SEC-WEB-026` のうちabsolute HTTPS URLであり、userinfo・443以外のport・query・fragment・IP literal・localhost／`.local` のhost・制御文字を含まないこと（表示の安全。許可originの照合とURLの長さは含めない）である。本文・名称・URLの長さ、`Cc`、前後の空白、Sponsor Logoの許可originは書込みの規則（`400`・`422`）であり、応答schemaでは検査せず、保存値をそのまま返す（管理者が値を確認してPATCHで直せるようにする）。時刻は §10 の形式で返し、DBのマイクロ秒の端数を不一致としない。満たさない行を推測値で補わず、黙って除外もしない。listは1行でも満たさなければ全体を失敗とする。§18.1 のreplayで返す現在の詳細も同じとする。
2. Eventが2件以上ある場合。対象は、Eventを読む `API-ADM-CNT-001`・`002`、当該Event（`API-PUB-READ-002` と同じ前提）に行を作る `005`・`011`・`019`、当該Eventの行だけを返すlist・detailの `003`・`004`・`009`・`010`・`017`・`018` とする。いずれの行も選ばず、全Eventの行を混ぜて返さない。参照（`faq_ref`・`announcement_ref`・`logo_ref`）で行を指定するPATCH・命令（`006`〜`008`、`012`〜`016`、`020`・`021`）はEventの件数を判定しない。Eventが0件の場合の扱いは各Operationの規定に従う。
3. mutation（`API-ADM-CNT-002`、`005`〜`008`、`011`〜`016`、`019`〜`021`）は、返す詳細を同じtransactionの中でcommitの前に1の応答schemaで検査する。満たさない場合はrollbackし、行の変更、Transport Idempotencyの記録（§18.1）、Auditを残さない。2の場合も、行・記録・Auditを作らない。
4. 1〜3の `500` では、別のtransactionでもAuditを書かない。変更は起きておらず、`SPEC-160` §37 のimportant failureとして扱わない。調査にはApplication Logの `request_id` を使う。

いずれもClientの再試行では直らない保存値の不整合であり、`409`・`503` や新しいerror codeに変換しない。管理画面の表示は `SPEC-130` §57 のerror表の `500`（安全な汎用errorと `request_id`）に従う。

## 42. Karaoke Slot manage

### API-ADM-KRK-003 — Generate Slots

- **POST** `/api/v1/admin/karaoke/slots/generate`
- **Capability:** `karaoke_slots.manage`
- **Idempotency-Key:** required
- **Body:** scope refs[], `window_start`, `window_end`, `template="STANDARD"`
- **Zod:** non-empty scopes; timestamps; `window_start < window_end`
- **DB:** scope rows Internal ID ascending `FOR UPDATE`; deterministic candidates; exact-match rows reuse; non-identical overlap anywhere -> rollback all。
- **Constraint:** exact identity unique + GiST `ex_karaoke_slots_scope_occupancy`。
- **Success:** generated refs + reused refs。
- **Conflict:** `409 SLOT_GENERATION_OVERLAP`。
- **Trace:** `KRK-GEN-001〜009`, `DB-TXN Slot batch generation`.

### API-ADM-KRK-004 — Stop sales

`POST /api/v1/admin/karaoke/slots/{slot_ref}/stop-sales`

Slot `FOR UPDATE`; only upper-spec permitted state transitions。Existing Hold / Soldを破壊しない。

### API-ADM-KRK-005 — Resume sales

`POST /api/v1/admin/karaoke/slots/{slot_ref}/resume-sales`

Only state/preconditions allowed by `KRK-EDT-*`; overlap / time predicateを再検査。

### API-ADM-KRK-006 — Edit Slot

`PATCH /api/v1/admin/karaoke/slots/{slot_ref}`

Allowlist fields: up-stream permitted scope/time/sales configuration relation only。Slot `FOR UPDATE`; GiST exclusion fallback。Held / sold / historical integrityを破るeditは禁止。

### API-ADM-KRK-008 — Slot list

- **Method:** `GET`
- **Path:** `/api/v1/admin/karaoke/slots`
- **Auth:** verified Identity + active `ADMINISTRATOR`
- **Capability:** `karaoke_slots.manage`
- **Query:** §48.3 `karaokeSlotListQuery` allowlist。`usage_date`は`Asia/Tokyo`業務日としてserver-side解釈する。
- **Transaction:** read only
- **Response 200:** list envelope。各itemは`slot_ref`, `state`, `exclusive_scope_ref`, `sales_configuration_ref`, `usage_start`, `usage_end`, `cycle_end`を含む。Internal ID、Hold owner、Customer identityを返さない。
- **Sort:** `usage_start ASC, public_ref ASC`。
- **Trace:** `FR-ADM-009`, `PG-ADM-007`, `KRK-SCP-*`, `DB-KRK-*`.

### API-ADM-KRK-009 — Slot detail

- **Method:** `GET`
- **Path:** `/api/v1/admin/karaoke/slots/{slot_ref}`
- **Capability:** `karaoke_slots.manage`
- **Lookup:** `slot_ref` Public Reference。Internal ID lookupを試行しない。
- **Response 200:** `slot_ref`（uuid, non-null）, `state`（`AVAILABLE|HELD|SOLD|SALES_STOPPED`, non-null）, `exclusive_scope_ref`（uuid, non-null）, `sales_configuration_ref`（uuid, non-null）, `usage_start` / `usage_end` / `cycle_end`（timestamp, non-null）, `hold_ref`（uuid, nullable）, `hold_state`（`ACTIVE|COMMITTED|RELEASED|EXPIRED`, nullable）, `reservation_ref`（uuid, nullable）, `reservation_state`（`CONFIRMED|CANCELED`, nullable）。Customer identity / Order内容 / raw Email / Internal IDを返さない。
- **404:** unknown ref。
- **Trace:** `FR-ADM-009,011`, `PG-ADM-009`, `KRK-EDT-*`.

### API-ADM-KRK-010 — Exclusive Scope list

- **Method:** `GET`
- **Path:** `/api/v1/admin/karaoke/exclusive-scopes`
- **Capability:** `karaoke_slots.manage`
- **Query:** `{ limit, cursor }` allowlist。
- **Response 200:** list envelope。各itemは`scope_ref`, `name`, `sort_order`を含む。ScopeはDomain Stateを持たないためstate fieldを返さない。
- **Sort:** `sort_order ASC, public_ref ASC`。
- **Trace:** `FR-ADM-010`, `PG-ADM-008`, `KRK-SCP-*`, `DB-KRK-*`.

### API-ADM-KRK-011 — Exclusive Scope detail

- **Method:** `GET`
- **Path:** `/api/v1/admin/karaoke/exclusive-scopes/{scope_ref}`
- **Capability:** `karaoke_slots.manage`
- **Response 200:** `scope_ref`, `name`, `sort_order`。
- **404:** unknown ref。Slot generationは既存 `API-ADM-KRK-003` を使用し、本書はScopeのmutationを定義しない。
- **Trace:** `FR-ADM-010`, `PG-ADM-008`.

## 43. Reservation cancellation / recovery boundary

### API-ADM-KRK-007 — Cancel Reservation

- **POST** `/api/v1/admin/karaoke/reservations/{reservation_ref}/cancel`
- **Capability:** 通常管理画面から自由取消を許すCapabilityは上流で独立定義されていないため、`recovery.exception.execute` が**SPEC-090で許可されたNormal Cancellation causeとして明示された運用文脈に限り**使用可能。
- **DB lock:** Karaoke Ticket `FOR UPDATE` → Reservation。
- **Precondition:** Reservation `CONFIRMED`; common Ticket cancellation rule。
- **Effects:** Reservation `CANCELED`; unused Ticket `CANCELED`; Slot remains `SOLD`; Hold remains `COMMITTED`; no resale。
- **Idempotency-Key:** required（§18、`API-IDM-011`）。記録（§18.1）を作り、replayは下の `Idempotency` 行（existing cancellation result reuse）に従う（`API-IDM-007`）。
- **Idempotency:** existing cancellation result reuse。

本endpointをgeneric cancellation / invariant bypassとして利用してはならない。SPEC-130 / 150が具体的なUI / Runbookを定義する。

## 44. Refund

### API-ADM-PAY-001 — Request full refund

- **POST** `/api/v1/admin/orders/{order_ref}/refund`
- **Auth:** Administrator
- **Capability:** `recovery.exception.execute`。Refundは上流 `PAY-AZ-*` のauthorized payment operationとしてのみ許可。
- **Body:** `{ "reason": "<allowlisted operational reason>" }`
- **Idempotency-Key:** required
- **Precondition:** eligible confirmed payment, no succeeded/live duplicate full refund。
- **DB phase A:** create/reuse Refund Record Business Cause; unique / `ux_refund_records_order_live_full`。
- **External:** Stripe full refund outside DB transaction, same Stripe idempotency key on retry。
- **DB phase B:** persist provider result。Financial Refund successはDomain cancellation成功と分離。
- **Response:** Refund Record public operational summary。Provider result unknown -> review, not duplicate refund。
- **Trace:** `PAY-RFD-*`, `PAY-AZ-*`, `DB-PAY-*`.

## 45. QR token rotation recovery

### API-ADM-TQR-001

- **POST** `/api/v1/admin/tickets/{ticket_ref}/qr-token/rotate`
- **Capability:** `recovery.exception.execute`
- **Use:** confirmed compromise / authorized recovery only。
- **DB:** Ticket row lock; existing Active Token revoke; new token generate; active partial unique。
- **No effect:** Ticket state/owner/Order/Check-in history unchanged。
- **Old scan:** `TOKEN_REVOKED`。
- **Security:** new raw tokenをAdmin responseへ返さない。Owner QR endpointから取得させる。

## 46. Public content manage

Capability `public_content.manage`。Event / FAQ / AnnouncementのAdmin read / mutationはすべて本CapabilityをRequestごとにServer-side評価する。Publication Stateは`DRAFT|PUBLISHED|ARCHIVED`を使用し、許可Transitionは`SPEC-030 §8.2`のState Machineだけとする。保存値が応答schemaを満たさない場合とEventが2件以上の場合は §41 `API-ADM-READ-004` に従う。

```text
DRAFT -> PUBLISHED
PUBLISHED -> DRAFT
PUBLISHED -> ARCHIVED
DRAFT -> ARCHIVED
ARCHIVED -> DRAFT
```

Publication commandは`POST .../{command}`の命令subresourceとし、任意State値の `PATCH` で代替しない。mass assignment禁止。`DRAFT` / `ARCHIVED` をpublic responseへ出さない。

### API-ADM-CNT-001 — Read Event public fields

- **Method:** `GET`
- **Path:** `/api/v1/admin/event`
- **Capability:** `public_content.manage`
- **Transaction:** read only
- **Response 200:** `event_ref`, `name`, `summary`, `starts_at`, `ends_at`, `venue_name`, `venue_details`, `access_information`, `participant_notices`, `business_timezone`, `updated_at`。未設定のnullable外部事実は`null`のまま返し、推測値で埋めない。
- **Event:** §26.1 `API-PUB-READ-002` と同じ当該Eventを読む。Eventが0件なら `404 RESOURCE_NOT_FOUND` とする。Eventが2件以上の場合と保存値が応答schemaを満たさない場合は、§46 冒頭のとおり §41 `API-ADM-READ-004` に従う（`UCR-110-030`）。
- **Trace:** `FR-ADM-018`, `PG-ADM-018`, `BR-EVT-001`, `app.events`, `uq_events_public_ref`.

### API-ADM-CNT-002 — Update Event public fields

- **Method:** `PATCH`
- **Path:** `/api/v1/admin/event`
- **Capability:** `public_content.manage`
- **Idempotency-Key:** required
- **Body allowlist:** `name`, `summary`, `starts_at`, `ends_at`, `venue_name`, `venue_details`, `access_information`, `participant_notices`, `expected_updated_at`（optional optimistic precondition）。
- **Zod:** strict object。`name` は空でない文字列（nullは不可。trimしない。`SPEC-100` §13.1・`DB-SEED-003` と同じ）。`summary`・`venue_name`・`venue_details`・`access_information`・`participant_notices` は文字列またはnull（nullは未設定へ戻す。空文字列 `""` はそのまま保存し、nullへ変換しない）。文字列はlone surrogateとU+0000を含まない。`starts_at`・`ends_at` は §10 の応答形式（`YYYY-MM-DDTHH:mm:ss.sssZ`）の年0001〜9999の文字列またはnull（年0000はPostgreSQLの `timestamptz` で表せないので受け取らない）。`expected_updated_at` は §10 のcanonical形式だけを受け、省略できるがnullは不可。`starts_at < ends_at` when both non-null。編集field（`expected_updated_at` 以外の8 field）が1つもないbodyは受け取らない。これらの違反は `400 VALIDATION_FAILED` とする。`business_timezone` / Internal ID / stateは受け取らない（`UCR-110-030`）。
- **Name（`UCR-030-008`）:** Bodyの `name` がCR（U+000D）またはLF（U+000A）を含む場合は `400 VALIDATION_FAILED` とし、どのfieldも変更しない（`SPEC-030` `BR-EVT-006`）。CR・LFを除去・置換して保存しない。CR・LF以外の文字は本項で拒否しない。DBのCHECK `ck_events_name_single_line`（`SPEC-100` §13.1）は最後の防御とする。
- **Event:** `API-ADM-CNT-001` と同じ当該Eventを対象とする。Eventが0件なら `404 RESOURCE_NOT_FOUND` とし、どの行も変えず、Transport Idempotencyの記録（§18.1）もAuditも残さない。Eventが2件以上の場合と保存値が応答schemaを満たさない場合は §41 `API-ADM-READ-004` に従う。
- **判定の順序（`UCR-110-030`）:** 対象のEvent行を `FOR UPDATE` でlockし、lockした行で判定する。同じ `Idempotency-Key` で同じ内容の再送（§18.1 `API-IDM-006` の2のreplay）は、以下の判定に進まず、行を変えず、記録とAuditを新たに書かず、`200` で現在のEventを返す（`API-IDM-007`。§46.1 と同じ）。初回の要求は、Eventが0件の `404`、`expected_updated_at` の照合、期間の判定、NOOPの判定、更新の順に判定する。
- **Conflicts:** `expected_updated_at` があれば `SPEC-100` `DB-TIM-004` と §10 に従ってlockした行と照合し、不一致は `409 STATE_CONFLICT` とする（同時の要求は、後の要求がlockを待った後の照合で検出する）。省略した場合は照合せず、lockで直列化した後勝ちとし、`409` にしない。Clientは最新値を再取得し、local変更を自動再送しない。
- **Period:** bodyの `starts_at`・`ends_at` の片方と現在値を合わせて `starts_at >= ends_at` になる場合は `422 DOMAIN_RULE_VIOLATION` とし、何も変えない（`ck_events_period` は最後の防御）。
- **NOOP:** 指定した編集fieldの値がすべて現在値と同じ場合は、更新せず `updated_at` を進めず、Audit `NOOP`（`changed_fields` は空）と記録（§18.1。`API-IDM-004` のNOOP）を書いて `200` で現在のEventを返す。
- **Response 200:** updated Event public fields（`API-ADM-CNT-001`と同形）。
- **Transaction:** single Event row update。External callなし。既存Order / Ticket / Reservation / Goods権利を変更しない。`updated_at` の進め方は `SPEC-100` `DB-TIM-004` に従う。
- **Audit:** `PRIVILEGED_OPERATION`。changed field names（実際に値が変わったFieldの名前だけ。NOOPは空）、event ref、result（更新は `COMMITTED`、NOOPは `NOOP`）。Fieldの値、Idempotency-Key、`expected_updated_at` の値はAudit・logへコピーしない（`SPEC-160` `OBS-AUD-006`）。更新（NOOPを含む）と同じtransactionで書き、Auditの書込みが失敗した場合はtransaction全体をrollbackして成功を返さない（`SPEC-160` §36.1）。認可を通った後の `400`・`404`・`409`・`422` と、同じkeyのreplayではAuditを書かない（`UCR-110-030`）。
- **Trace:** `FR-ADM-018,020`, `BR-EVT-001,003,004`, `ADM-CNT-001`, `app.events`, `uq_events_public_ref`.

### API-ADM-CNT-003 — FAQ list

- **Method:** `GET`
- **Path:** `/api/v1/admin/faqs`
- **Capability:** `public_content.manage`
- **Query:** §48.3 `faqListQuery`。
- **Response 200:** list envelope。各itemは`faq_ref`, question summary, `state`, `sort_order`, `published_at`, `updated_at`。`DRAFT|PUBLISHED|ARCHIVED`をAdmin authorization後に返す。
- **Sort:** `sort_order ASC, public_ref ASC`。
- **共通契約:** §46.1 の9（question summaryのkeyは `question`。当該Eventの行だけ）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `PG-ADM-019`.

### API-ADM-CNT-004 — FAQ detail

- **Method:** `GET`
- **Path:** `/api/v1/admin/faqs/{faq_ref}`
- **Capability:** `public_content.manage`
- **Response 200:** `faq_ref`, question, answer, `state`, `sort_order`, `published_at`, `updated_at`。
- **404:** unknown ref。
- **共通契約:** §46.1 の9（当該Eventの行だけ）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `PG-ADM-019`.

### API-ADM-CNT-005 — Create FAQ draft

- **Method:** `POST`
- **Path:** `/api/v1/admin/faqs`
- **Capability:** `public_content.manage`
- **Idempotency-Key:** required
- **Body allowlist:** `question`, `answer`。strict object。`state`は受け取らず、serverが`DRAFT`で作成する。
- **Success:** `201` newly created draft。
- **共通契約:** §46.1 の7・8・10（項目の制約、当該Event、`201` / replay `200`、Audit）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `PG-ADM-019`, `BR-EVT-002`.

### API-ADM-CNT-006 — Update FAQ

- **Method:** `PATCH`
- **Path:** `/api/v1/admin/faqs/{faq_ref}`
- **Capability:** `public_content.manage`
- **Idempotency-Key:** required
- **Body allowlist:** `question`, `answer`, `sort_order`, `expected_updated_at`（必須）。`state` / Internal IDは受け取らない。`state`変更はcommand operationを使用する。編集Fieldを1つ以上要求する（§46.1 の2）。
- **Precondition:** current stateが`DRAFT`または`PUBLISHED`。`ARCHIVED`は編集できない。`ARCHIVED`の直接`PUBLISHED`化は行わない。
- **Conflict:** `409 STATE_CONFLICT`（初回の要求で、current stateが`ARCHIVED`、または`expected_updated_at`の不一致。§46.1 の2〜4）。同じkeyのreplayは、stateと`expected_updated_at`を判定せず `200`（§46.1 の4）。
- **共通契約:** §46.1 の2〜7・10（`UCR-110-027`）。
- **Response 200:** updated FAQ（`API-ADM-CNT-004`と同形）。
- **Trace:** `FR-ADM-018,020`, `PG-ADM-019`.

### API-ADM-CNT-007 — Publish FAQ

- `POST /api/v1/admin/faqs/{faq_ref}/publish`
- **Capability:** `public_content.manage`; **Idempotency-Key:** required
- **Precondition:** current `DRAFT`。既に`PUBLISHED`なら `200` の既存結果（NOOP。§46.1 の5）。同じkeyのreplayは、current stateを問わず `200`（§46.1 の4）。`ARCHIVED`から直接publishしない。
- **Effect:** `DRAFT -> PUBLISHED`; `published_at`をserverが設定。既存Order / Ticket / Reservation / Goods権利を変更しない。
- **Conflict:** 初回の要求で上記以外のcurrent stateは`409 STATE_CONFLICT`。
- **Response 200:** updated FAQ（Publication Stateを含む）。
- **共通契約:** §46.1（Body `{ expected_updated_at }`、判定の順序、既に`PUBLISHED`のNOOP、`published_at`、Audit）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `BR-EVT-002,003`, `ADM-CNT-001`.

### API-ADM-CNT-008 — Archive FAQ

- `POST /api/v1/admin/faqs/{faq_ref}/archive`
- **Capability:** `public_content.manage`; **Idempotency-Key:** required
- **Precondition:** current `DRAFT|PUBLISHED`。既に`ARCHIVED`なら `200` の既存結果（NOOP。§46.1 の5）。同じkeyのreplayは、current stateを問わず `200`（§46.1 の4）。
- **Effect:** `-> ARCHIVED`。publicから除外。
- **Response 200:** updated FAQ。初回の要求の成功とNOOPは `state=ARCHIVED`。同じkeyのreplayは現在の詳細で、stateを問わない（§46.1 の4）。
- **共通契約:** §46.1（Body `{ expected_updated_at }`、判定の順序、既に`ARCHIVED`のNOOP、`published_at`、Audit）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `BR-EVT-002`.

### API-ADM-CNT-009 — Announcement list

- **Method:** `GET`
- **Path:** `/api/v1/admin/announcements`
- **Capability:** `public_content.manage`
- **Query:** §48.3 `announcementListQuery`。
- **Response 200:** list envelope。各itemは`announcement_ref`, `title`, `state`, `published_at`, `updated_at`。Admin authorization後に`DRAFT|PUBLISHED|ARCHIVED`を返す。
- **Sort:** `published_at DESC, public_ref DESC`（`published_at` がNULLの行は先頭。§46.1 の9、§48.3.10）。
- **共通契約:** §46.1 の9（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `PG-ADM-020`.

### API-ADM-CNT-010 — Announcement detail

- **Method:** `GET`
- **Path:** `/api/v1/admin/announcements/{announcement_ref}`
- **Capability:** `public_content.manage`
- **Response 200:** `announcement_ref`, `title`, `body`, `state`, `published_at`, `updated_at`。
- **404:** unknown ref。
- **共通契約:** §46.1 の9（当該Eventの行だけ）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `PG-ADM-020`.

### API-ADM-CNT-011 — Create Announcement draft

- `POST /api/v1/admin/announcements`
- **Capability:** `public_content.manage`; **Idempotency-Key:** required
- **Body allowlist:** `title`, `body`。serverが`DRAFT`で作成。`state`は受け取らない。
- **Success:** `201`。
- **共通契約:** §46.1 の7・8・10（項目の制約、当該Event、`201` / replay `200`、Audit）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `PG-ADM-020`.

### API-ADM-CNT-012 — Update Announcement

- `PATCH /api/v1/admin/announcements/{announcement_ref}`
- **Capability:** `public_content.manage`; **Idempotency-Key:** required
- **Body allowlist:** `title`, `body`, `expected_updated_at`（必須）。`state`変更はcommand operationを使用する。編集Fieldを1つ以上要求する（§46.1 の2）。
- **Precondition:** current stateが`DRAFT`または`PUBLISHED`。`ARCHIVED`は編集できない。
- **Conflict:** `409 STATE_CONFLICT`（初回の要求で、current stateが`ARCHIVED`、または`expected_updated_at`の不一致。§46.1 の2〜4）。同じkeyのreplayは、stateと`expected_updated_at`を判定せず `200`（§46.1 の4）。
- **共通契約:** §46.1 の2〜7・10（`UCR-110-027`）。
- **Response 200:** updated Announcement（`API-ADM-CNT-010`と同形）。
- **Trace:** `FR-ADM-018,020`, `PG-ADM-020`.

### API-ADM-CNT-013 — Publish Announcement

- `POST /api/v1/admin/announcements/{announcement_ref}/publish`
- **Capability:** `public_content.manage`; **Idempotency-Key:** required
- **Precondition:** current `DRAFT`。既に`PUBLISHED`なら `200` の既存結果（NOOP。§46.1 の5）。同じkeyのreplayは、current stateを問わず `200`（§46.1 の4）。`ARCHIVED`から直接publishしない。
- **Effect:** `DRAFT -> PUBLISHED`; `published_at`をserverが設定。
- **Response 200:** updated Announcement（Publication Stateを含む）。
- **共通契約:** §46.1（Body `{ expected_updated_at }`、判定の順序、既に`PUBLISHED`のNOOP、`published_at`、Audit）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `BR-EVT-002,003`.

### API-ADM-CNT-014 — Archive Announcement

- `POST /api/v1/admin/announcements/{announcement_ref}/archive`
- **Capability:** `public_content.manage`; **Idempotency-Key:** required
- **Precondition:** current `DRAFT|PUBLISHED`。既に`ARCHIVED`なら `200` の既存結果（NOOP。§46.1 の5）。同じkeyのreplayは、current stateを問わず `200`（§46.1 の4）。
- **Effect:** `-> ARCHIVED`。
- **Response 200:** updated Announcement。初回の要求の成功とNOOPは `state=ARCHIVED`。同じkeyのreplayは現在の詳細で、stateを問わない（§46.1 の4）。
- **共通契約:** §46.1（Body `{ expected_updated_at }`、判定の順序、既に`ARCHIVED`のNOOP、`published_at`、Audit）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `BR-EVT-002`.

### API-ADM-CNT-015 — Restore FAQ to draft

- `POST /api/v1/admin/faqs/{faq_ref}/restore-draft`
- **Capability:** `public_content.manage`; **Idempotency-Key:** required
- **Precondition:** current `PUBLISHED|ARCHIVED`。既に`DRAFT`なら `200` の既存結果（NOOP。§46.1 の5）。同じkeyのreplayは、current stateを問わず `200`（§46.1 の4）。
- **Effect:** `PUBLISHED|ARCHIVED -> DRAFT`（`SPEC-030 §8.2`）。`DRAFT`はpublicへ出さない。
- **Forbidden:** `ARCHIVED -> PUBLISHED` をdirect actionとして提供しない。
- **Response 200:** updated FAQ。初回の要求の成功とNOOPは `state=DRAFT`。同じkeyのreplayは現在の詳細で、stateを問わない（§46.1 の4）。
- **共通契約:** §46.1（Body `{ expected_updated_at }`、判定の順序、既に`DRAFT`のNOOP、`published_at`は保持、Audit）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `BR-EVT-002`.

### API-ADM-CNT-016 — Restore Announcement to draft

- `POST /api/v1/admin/announcements/{announcement_ref}/restore-draft`
- **Capability:** `public_content.manage`; **Idempotency-Key:** required
- **Precondition:** current `PUBLISHED|ARCHIVED`。既に`DRAFT`なら `200` の既存結果（NOOP。§46.1 の5）。同じkeyのreplayは、current stateを問わず `200`（§46.1 の4）。
- **Effect:** `PUBLISHED|ARCHIVED -> DRAFT`。
- **Response 200:** updated Announcement。初回の要求の成功とNOOPは `state=DRAFT`。同じkeyのreplayは現在の詳細で、stateを問わない（§46.1 の4）。
- **共通契約:** §46.1（Body `{ expected_updated_at }`、判定の順序、既に`DRAFT`のNOOP、`published_at`は保持、Audit）（`UCR-110-027`）。
- **Trace:** `FR-ADM-018`, `BR-EVT-002`.

Content safety: raw HTML / scriptをAdmin preview / detailでtrustedとして実行しない。sanitization contractは`SPEC-140`。

## 46.1 Public content administration common contract

`UCR-110-027`。FAQ（`API-ADM-CNT-003`〜`008`、`015`）とAnnouncement（`API-ADM-CNT-009`〜`014`、`016`）の管理Operation（以下「FAQ・Announcement」）の共通の規則を定める。新しいerror code・State・Capability・DB列は追加しない（`409 STATE_CONFLICT` など §21 の既存のcodeを使う）。

1. **Body（命令POST）:** `API-ADM-CNT-007`・`008`・`015`・`013`・`014`・`016` のBodyは `{ expected_updated_at }` のstrict objectとし、`expected_updated_at` は必須とする（形式と照合は §10 に従う）。target state、`published_at`、その他のfieldを受け取らない（§54）。未知のfieldは `400 VALIDATION_FAILED`、JSONでないbody（空のbodyと重複したkeyを含む）は `400 MALFORMED_REQUEST`、JSONでないContent-Typeは `415 UNSUPPORTED_MEDIA_TYPE` とする（§21）。bodyの検証はRole + Capabilityの確認の後、pathの検証と対象の照会の前に行い、bodyの誤りは対象を照会せず、段階3（§24.1）を記録しない。Transport Idempotencyのrequest digest（§18.1）のbodyは検証後の値とする。
2. **PATCH（`API-ADM-CNT-006`・`012`）:** 編集Field（FAQは `question`・`answer`・`sort_order`、Announcementは `title`・`body`）を1つ以上要求し、必須の `expected_updated_at`（形式と照合は §10 に従う）を加えたstrict objectとする。編集Fieldがない（`expected_updated_at` だけの）要求は `400 VALIDATION_FAILED` とする。編集Fieldの `null` は受け付けず、省略は変更なしとする。`state`、`published_at`、Internal IDは受け取らない。PATCHできるcurrent stateは `DRAFT` と `PUBLISHED` で、`ARCHIVED` は `409 STATE_CONFLICT`（先に `restore-draft`）とする。PATCHは `state` と `published_at` を変えない。指定した編集Fieldの値がすべて現在の値と同じPATCHはNOOPとする（4・5）。
3. **`expected_updated_at` と `updated_at`:** 行の `updated_at` との比較と、`updated_at` の進め方は `SPEC-100` `DB-TIM-004`（`UCR-100-007`）に従い、本書はAPI側の規則だけを定める。`expected_updated_at` は §10 のcanonical形式（`YYYY-MM-DDTHH:mm:ss.sssZ`）だけで受け、それ以外（offset付き、小数部の桁数が3でない値を含む）は `400 VALIDATION_FAILED` とする（§10、`UCR-100-007`）。照合は §10 のとおり行の `updated_at` をmillisecondへ切り捨てた値と比べ、一致しなければ `409 STATE_CONFLICT`（`details: null`）とし、行を変えない。Clientは最新の値を再取得し、local変更を自動で再送しない。応答の `updated_at` はmillisecond精度（§10）である。FAQ・Announcementでは `expected_updated_at` はPATCHと命令POSTの両方で必須とする。行を変えないNOOP（5）は `updated_at` を変えない。
4. **判定の順序（transaction内）:** Role + Capabilityの確認、bodyとpathの検証、段階3（§24.1）の後に、Idempotency-Keyの記録を判定する（§18.1。記録のINSERTの位置は `SPEC-100` `DB-IDM-002`）。
   - replay（`API-IDM-006` の2。同じkeyで同じ内容の再送。同じkeyの同時要求のうち、`API-IDM-009` により先の要求のcommitを待って2になったものを含む）は、以下の判定（current state、`expected_updated_at`、5のNOOP）を行わず、行を変えず、記録とAuditを新たに書かず、`200` で対象の現在の詳細（`API-ADM-CNT-004`・`010` と同形）を返す（`API-IDM-007`。作成のreplayは8）。例えば、記録の期限内（`API-IDM-008`）であれば、PATCHの成功後の同じkeyの再送は、行の `updated_at` が進んでいても `409` にならない。`publish` の成功後に別の操作で `ARCHIVED` になった後の同じkeyの再送も、`409` ではなく `200` で現在の（`ARCHIVED` の）詳細を返す。期限後の同じkeyの要求は初回として判定する。
   - 同じkeyで別の内容の要求は、以下の判定を行わず `409 IDEMPOTENCY_KEY_REUSED`（`API-IDM-006` の3）とする。
   - 初回（`API-IDM-006` の1）の要求だけを、同じtransactionで次の順に判定する。命令POST・PATCHとも、対象の行を `FOR UPDATE` でlockし（§47.1 のSponsor Logoと同じ）、lockした行のcurrent stateと `updated_at` で判定する。別のkeyで同じ命令が同時に届いた場合、後の要求はlockの後に既に目標stateなので `200` のNOOP（5）になる。`409 STATE_CONFLICT` は、lockの後に許可しないstate、`ARCHIVED` のPATCH、`expected_updated_at` の不一致になった場合だけとする。state と `updated_at` を `WHERE` に入れた条件付きUPDATEは、lockの下での防御の層として併用してよい。
   - 命令POST: (1) 対象がなければ `404 RESOURCE_NOT_FOUND`。(2) current stateが命令の目標stateと同じなら5のNOOP（`200`）。(3) current stateが命令の許可stateでなければ `409 STATE_CONFLICT`。(4) `expected_updated_at` が一致しなければ `409 STATE_CONFLICT`。(5) 遷移する。
   - PATCH: (1) 対象がなければ `404`。(2) current stateが `ARCHIVED` なら `409`。(3) `expected_updated_at` が一致しなければ `409`。(4) 指定した編集Fieldの値（7のtrim後）がすべて現在の値と同じなら5のNOOP（`200`）。(5) それ以外は更新する。

   | Operation | 命令 | 許可するcurrent state | 目標state（NOOP） |
   |---|---|---|---|
   | `API-ADM-CNT-007`・`013` | `publish` | `DRAFT` | `PUBLISHED` |
   | `API-ADM-CNT-008`・`014` | `archive` | `DRAFT`・`PUBLISHED` | `ARCHIVED` |
   | `API-ADM-CNT-015`・`016` | `restore-draft` | `PUBLISHED`・`ARCHIVED` | `DRAFT` |

   許可しないcurrent state（`ARCHIVED` の `publish` など）は `409 STATE_CONFLICT` とし、`ARCHIVED -> PUBLISHED` の直接遷移を提供しない。
5. **NOOP:** (a) 命令: 初回の要求（4）でcurrent stateが命令の目標stateと同じ場合は、別の `Idempotency-Key` による再送でも、`expected_updated_at` を照合せず `200` で現在の詳細を返す（応答を失った後の別keyの再送が `409` にならない）。行を変えず（`updated_at`・`published_at` を含む）、記録（§18.1）は、`API-IDM-004` の記録だけを書く最小のtransactionではなく、lockして判定したこのtransactionで、`NOOP` のAudit（10）とともに書く（`API-IDM-004` のただし書き）。(b) PATCH: `404`・`ARCHIVED` の `409`・`expected_updated_at` の不一致の `409` の後で、指定した編集Fieldの値（7のtrim後）がすべて現在の値と同じなら、UPDATEせず `updated_at` を進めず、`200` で現在の詳細を返す。記録（§18.1）は (a) と同じく判定したtransactionで、`NOOP` のAudit（`changed_fields` は空）とともに書く。命令のNOOPと異なり、`expected_updated_at` の照合の後に判定する。同じkeyで同じ内容の再送は (a)(b) に当たらず、4のreplayとして扱う（記録とAuditを新たに書かない）。同じkeyで別の内容の要求は、(a)(b) とも §18.1 のとおり `409 IDEMPOTENCY_KEY_REUSED` とする。
6. **`published_at`:** `publish` は遷移のたびに `published_at` をtransactionの時刻（`transaction_timestamp()`）へ設定する（再公開でも設定し直す）。`restore-draft`・`archive`・PATCHは `published_at` を変えない。公開したことのない行は `NULL` のままで、`restore-draft` または `archive` の後の `DRAFT`・`ARCHIVED` の行は直近の公開時刻を保持する。管理のdetail・listは全stateで `published_at` を返す。公開read（`API-PUB-002`・`003`）は `PUBLISHED` だけを返し、そこでは `published_at` は常にNULLでない。`SPEC-100` §13.2・§13.3 に `published_at` のCHECKは加えない。
7. **項目の制約:** 前後の空白をECMAScript `String.prototype.trim()` 相当で除いてから検証し、trim後の値を保存する。いずれもwell-formedなUnicode文字列（lone surrogateを含まない）に限り、反する値（空白だけの値と `null` を含む）は補正せず `400 VALIDATION_FAILED` とし、どのfieldも変更しない。切り詰め、U+FFFDへの置き換え、該当code pointの除去をしない。DBにCHECKは追加しない。

   | 資源 | Field | 規則 |
   |---|---|---|
   | FAQ | `question` | trim後1〜200 Unicode code points、`Cc` を含まない |
   | FAQ | `answer` | trim後1〜5000 Unicode code points。`Cc` のうち U+000A（改行）だけ許可する |
   | FAQ | `sort_order` | 0〜2147483647の整数。PATCHだけで受け、作成は受けず `0`（DBの既定値）で作る |
   | Announcement | `title` | trim後1〜200 Unicode code points、`Cc` を含まない |
   | Announcement | `body` | trim後1〜10000 Unicode code points。`Cc` のうち U+000A（改行）だけ許可する |

   Announcementに `sort_order` はない（`SPEC-100` §13.3）。
8. **作成（`API-ADM-CNT-005`・`011`）:** Bodyはstrict object（FAQは `question`・`answer`、Announcementは `title`・`body`）で、`state`・`sort_order`・`published_at`・`event_id` を受け取らない。作成する行は、当該Event（9と同じ前提。`API-PUB-READ-002`）に属し、`state=DRAFT`、`published_at=NULL` とする。Eventが0件なら `409 STATE_CONFLICT`、2件以上なら `500 INTERNAL_ERROR` とし、行・記録・Auditを作らない。成功は `201` で詳細（`API-ADM-CNT-004`・`010` と同形）を返し、同じkeyのreplayは `200` で、同じFAQ・Announcementの現在の詳細を返す（`API-IDM-007`）。
9. **管理のlist・detailと当該Event:** 管理のlist・detail（`API-ADM-CNT-003`・`004`・`009`・`010`）は当該Event（`API-PUB-READ-002`）の行だけを返す。Eventが0件ならlistは `items: []`、detailは `404 RESOURCE_NOT_FOUND`、2件以上ならいずれも `500 INTERNAL_ERROR` とする。FAQのlistのquestion summaryは、keyを `question` とし全文を返す（7の上限200 code points以下）。Announcementのlistの `published_at DESC, public_ref DESC`（§48.3.10）は、`published_at` がNULLの行（一度も公開していない `DRAFT`・`ARCHIVED`）を先頭に置く（`NULLS FIRST`。PostgreSQLの `DESC` の既定で、`ix_announcements_event_state_published` の並びと一致する）。`restore-draft` は `published_at` を保持するので、`DRAFT` でも `published_at` がNULLでない行がありうる。cursorは `published_at` をNULLでありうる値として符号化し（NULLと非NULLを区別して署名の対象とする）、NULLの区間（`public_ref DESC`）、続いて非NULLの区間（`published_at DESC, public_ref DESC`）の順にkeysetで辿る。cursorは§12 `API-QRY-005` のとおりOperation ID・`state` filterに結び付ける。公開API（`API-PUB-003`）は `PUBLISHED` だけを返し、`published_at` は常に非NULLなので、この順序の影響を受けない。
10. **Audit:** 作成・PATCH・`publish`・`archive`・`restore-draft`（FAQの `API-ADM-CNT-005`〜`008`・`015`、Announcementの `011`〜`014`・`016`）は、いずれも業務更新（NOOPでは記録の書込み）と同じtransactionで `PRIVILEGED_OPERATION` のAudit Eventを書き、Auditの書込みが失敗した場合はtransaction全体をrollbackして成功を返さない（`SPEC-160` §36.1）。NOOPでも同じで、記録（§18.1）も残らず、同じkeyの再送は初回の要求として判定し直す（`API-IDM-004`）。Auditには、`SPEC-160` §34 の必須項目（Actor、`public_content.manage`、Operation ID など）に加え、内容に関わる項目は次だけとし、本文を写さない。`target_type=PUBLIC_CONTENT`、`target_ref`（`faq_ref`・`announcement_ref`）、`before_state`・`after_state`（作成の `before_state` はなし）、`changed_fields`（作成はBodyで指定したFieldの名前、PATCHは実際に値が変わったFieldの名前だけ、`publish` は `state` と `published_at`、`archive`・`restore-draft` は `state`。NOOPは空）、`audit_result`（遷移・更新は `COMMITTED`、命令・PATCHのNOOPは `NOOP`）。`question`・`answer`・`title`・`body` の値、Idempotency-Key、`expected_updated_at` の値を、Audit・logへコピーしない（`SPEC-160` `OBS-AUD-006`）。`safe_change_summary` は `{}` とする。FAQ・Announcementの管理Operationの authenticated rejection（`SPEC-160` §37）は、Capabilityの拒否（`SPEC-160` §36.3）を指す。認可を通った後の `400`・`404`・`409` ではAuditを書かない（業務の変更がなく、結果は応答とlogで分かる）。同じkeyのreplay（4・8）は新しいAuditを書かない（初回の要求のAuditが既にある）。Event（`API-ADM-CNT-002`）とSponsor Logo（`API-ADM-CNT-019`〜`021`）のAuditは、それぞれの本文のとおりで、`SPEC-160` §37 の表に加える。Eventの更新（NOOPを含む）も `SPEC-160` §36.1 の同一transactionの対象とする（`API-ADM-CNT-002` の本文、`UCR-110-030`）。

## 47. Goods inventory manage

Capability `goods_inventory.manage`。Goods Inventory mutationはcurrent counterをDB row lock下で再評価し、既存Allocation / committed saleを破壊する調整を拒否する。

### API-ADM-GDS-001 — Read Goods inventory snapshot

- `GET /api/v1/admin/goods/inventory`
- **Capability:** `goods_inventory.manage`
- **Response 200:** list envelope。各itemは`goods_ref`, `saleable_capacity`, `held_quantity`, `committed_quantity`, `updated_at`。
- **Trace:** `FR-ADM-016`, `PG-ADM-013`.

### API-ADM-GDS-002 — Admin Goods list

- **Method:** `GET`
- **Path:** `/api/v1/admin/goods`
- **Capability:** `goods_inventory.manage`
- **Query:** §48.3 `goodsListQuery`。`goods_ref` / `sale_control_state`だけをallowlistし、任意sort / 非上流enumを受けない。
- **Response 200:** list envelope。各itemは`goods_ref`, `name`, `unit_price`, `sale_control_state`, sales period, `purchase_limit`, `saleable_capacity`, `held_quantity`, `committed_quantity`。
- **Sort:** server canonical goods list order。Clientから任意sortを送らない。
- **Trace:** `FR-ADM-016`, `PG-ADM-013`.

### API-ADM-GDS-003 — Admin Goods detail

- `GET /api/v1/admin/goods/{goods_ref}`
- **Capability:** `goods_inventory.manage`
- **Response 200:** `goods_ref`, `name`, `description`, `unit_price`, `sales_starts_at`, `sales_ends_at`, `sale_control_state`, `purchase_limit`, inventory counters, `updated_at`。
- **404:** unknown ref。
- **Trace:** `FR-ADM-016`, `PG-ADM-014`.

### API-ADM-GDS-004 — Update Goods public / sales fields

- `PATCH /api/v1/admin/goods/{goods_ref}`
- **Capability:** `goods_inventory.manage`; **Idempotency-Key:** required
- **Body allowlist:** `name`, `description`, `unit_amount`, `currency`, `sales_starts_at`, `sales_ends_at`, `sale_control_state`（`ENABLED|SUSPENDED`）, `purchase_limit`, `expected_updated_at`（optional）。
- **Forbidden:** Inventory counter（`saleable_capacity` / `held_quantity` / `committed_quantity`）を同PATCHへ混在させない。Inventory変更は`API-ADM-GDS-005`を使用する。
- **DB:** Goods row `FOR UPDATE`; conditional update; `sales_starts_at < sales_ends_at` CHECK fallback。
- **Unit amount（`UCR-030-006`）:** Bodyに `unit_amount` がある場合、通貨の最小単位で0以上99,999,999以下の整数（`SPEC-030` `BR-SAL-011` の金額の上限）でなければ `400 VALIDATION_FAILED` とし、どのfieldも変更しない。上限へ切り詰めない。DBのCHECK（`SPEC-100` `DB-MNY-003`）は最後の防御であり、本検証の代わりにしない。既存のOrder Item Snapshotの単価とOrderの合計は変えない（`BR-SAL-002`）。
- **Name（`UCR-030-005`）:** Bodyに `name` がある場合、ECMAScript `String.prototype.trim()` 相当で前後の空白を除いてから `SPEC-030` `BR-SAL-010` の規則（空でない、well-formed、1〜200 Unicode code points、`Cc` を含まない）で検証し、trim後の値を保存する。反する値（空白だけの値と `null` を含む）は `400 VALIDATION_FAILED` とし、どのfieldも変更しない。切り詰め、置換文字（U+FFFD）への置き換え、該当code pointの除去で補正しない。DBのCHECK（`SPEC-100` `DB-SAL-003`）は最後の防御であり、本検証の代わりにしない。既存のOrder Item Snapshotの名称は変えない（`BR-SAL-002`）。
- **Currency（`UCR-030-002`）:** Bodyに `currency` があり、その値が当該Eventの他の販売設定（対象の行を除くEntry Ticket Offering、Karaoke Sales Configuration、Goods）のいずれの `currency` とも一致しない場合は、`422 DOMAIN_RULE_VIOLATION` とし、どのfieldも変更しない（`SPEC-030` `BR-SAL-009`）。他の販売設定の `currency` が揃っていれば、それと異なる値への変更を拒否する。他の販売設定に `currency` が2種類以上ある（規則に反した混在。`SPEC-030` §28 `UCR-030-002`）場合は、そのいずれかと同じ値への変更を受け付け、販売設定を1件ずつ同じ `currency` へ揃えて回復できるようにする。他の販売設定は、対象の行を `FOR UPDATE` した同じtransactionで読む。他の販売設定がなければ、`currency` の値を他と比べない。Bodyに `currency` がない変更では本検証を行わない。
- **Conflicts:** `409 STATE_CONFLICT` / `422 DOMAIN_RULE_VIOLATION`。
- **Effect:** 新規purchase判定へ反映し、既存Order Item price snapshotへ遡及しない（`BR-SAL-002`）。
- **Response 200:** updated Goods（`API-ADM-GDS-003`と同形）。
- **Trace:** `FR-ADM-016,020`, `BR-SAL-001,002,004,008`, `PG-ADM-014`.

### API-ADM-GDS-005 — Inventory adjustment

- `POST /api/v1/admin/goods/{goods_ref}/inventory-adjustments`
- **Capability:** `goods_inventory.manage`; **Idempotency-Key:** required
- **Body:** `{ "adjustment": <signed integer>, "expected_updated_at": "<optional>" }`。held / committed counterの直接編集値、Client-supplied reason code、free textは受け取らない。
- **Zod:** `adjustment`はnon-zero signed integer、`expected_updated_at`はoptional datetime。strict object。`reason_code`はbody / queryに存在しない。
- **Reason code:** serverが `reason_code = ADMINISTRATIVE_CAPACITY_ADJUSTMENT` を導出する（`SPEC-160 §28.1` / `OBS-GDS-004,005`）。Clientは選択・指定できず、free text・代替code・future reason enumを提供しない。新しいbusiness purpose / Capability / Domain State / UI制御を追加しない。
- **Precondition:** adjustment後も `held_quantity + committed_quantity <= saleable_capacity`。既存Allocation / committed sale / `COMPLETED` Handoffを破壊しない。
- **DB:** Inventory row `FOR UPDATE`; current counter再評価; conditional update; CHECK fallback。
- **Conflicts:** 負数 / 既存確定分を下回る調整は`422 DOMAIN_RULE_VIOLATION`。concurrent updateは`409 STATE_CONFLICT`。Clientは自動再送しない。
- **Transaction:** single DB transaction。External callなし。
- **Audit / same transaction:** 同一DB transactionで `goods.inventory_adjustment.completed` Audit Eventへ concrete Operation ID `API-ADM-GDS-005`、fixed `reason_code=ADMINISTRATIVE_CAPACITY_ADJUSTMENT`、signed adjustment quantity、safe before/after counters、resultを永続化する。Audit insert失敗時はBusiness transactionをrollbackし成功を返さない（`SPEC-160 §35 / §36 / §37`, `OBS-GDS-002`）。
- **Response 200:** `goods_ref`, `saleable_capacity`, `held_quantity`, `committed_quantity`, `updated_at`。
- **Trace:** `FR-ADM-016`, `BR-SAL-008`, `DB-GDS-001,003,004`, `SPEC-150 §56`, `SPEC-160 §28.1`, `OBS-GDS-002,004,005`.

## 47.1 Sponsor Logo administration

以下の5 Operationは `SPEC-130 PG-ADM-027` に接続し、verified Identity＋現在の `ADMINISTRATOR` Role＋`public_content.manage` を必須とする。Logo参照はuuidの `logo_ref`。全Body／Queryはstrict、通常hard delete／uploadは提供しない。

| Operation ID | Method / full path | Request / result |
|---|---|---|
| `API-ADM-CNT-017` | `GET /api/v1/admin/sponsor-logos` | `state?`, `limit?`, `cursor?`のみ。§48.3の専用list schema。全Publication Stateを管理参照可能 |
| `API-ADM-CNT-018` | `GET /api/v1/admin/sponsor-logos/{logo_ref}` | 単一Logoの管理detail。不存在は404 |
| `API-ADM-CNT-019` | `POST /api/v1/admin/sponsor-logos` | `display_name`, `image_url`, `link_url?`, `sort_order?`。DRAFT作成、新規201／同一試行replay200 |
| `API-ADM-CNT-020` | `PATCH /api/v1/admin/sponsor-logos/{logo_ref}` | 上記編集Fieldの1つ以上＋必須 `expected_updated_at: isoUtc`。更新後detailを200 |
| `API-ADM-CNT-021` | `POST /api/v1/admin/sponsor-logos/{logo_ref}/publication` | `{ action: 'PUBLISH' | 'UNPUBLISH' | 'ARCHIVE' | 'RESTORE_DRAFT', expected_updated_at: isoUtc }`。更新後detailを200 |

- **Fields:** Logoの `display_name` はtrim後1〜200 Unicode code pointsの必須plain text（`Cc`禁止）。Profileの任意80文字とは別契約。`image_url` は1〜2048 code pointsの許可origin上HTTPS URL、`link_url` は同じ長さ上限のHTTPS URLまたはnull（省略時はcreateでnull／PATCHで変更なし）。URL安全性は `SPEC-140`。`sort_order` は0〜2147483647の整数、createの省略時0。state／event_id／内部IDを編集Bodyで受け取らない。文字列の検証と保存、`null` の扱い、作成時の省略値は、下の「Input」「Create」「PATCH」に従う（`UCR-110-032`）。
- **Detail fields:** `logo_ref`, `display_name`, `image_url`, `link_url`, `sort_order`, `state`, `published_at`, `created_at`, `updated_at`。listは同じitemを標準list envelopeで返す。Public APIは管理時刻・stateを返さない。
- **Preconditions:** PATCHはDRAFT／PUBLISHEDのみ。ARCHIVEDは先にRESTORE_DRAFT。PUBLISHはDRAFT→PUBLISHED、UNPUBLISHはPUBLISHED→DRAFT、ARCHIVEはDRAFT／PUBLISHED→ARCHIVED、RESTORE_DRAFTはARCHIVED→DRAFTのみ。ARCHIVED→PUBLISHEDの直接遷移は不可。公開時は全必須Fieldと現在の画像許可originを再検証し `published_at` をserver時刻へ更新する。
- **Concurrency / failure:** MutationはIdempotency-Key必須。replayは元の結果へ収束し、同一key異内容は409。rowをFOR UPDATEし、`expected_updated_at` 不一致／禁止遷移は `409 STATE_CONFLICT`。入力違反は400、許可origin外は `422 DOMAIN_RULE_VIOLATION`。未知refは404。各変更の `updated_at` は必ず前値より進め、同じtimestampで別変更を識別不能にしない。保存値が応答schemaを満たさない場合とEventが2件以上の場合は §41 `API-ADM-READ-004` に従い `500 INTERNAL_ERROR` とする。
- **Input（`UCR-110-032`）:** `display_name`・`image_url`・`link_url`（`null` でない場合）は、前後の空白をECMAScript `String.prototype.trim()` 相当で除いてから検証し、trim後の値を保存する。いずれもwell-formedなUnicode文字列（lone surrogateを含まない）に限る。`display_name` はtrim後1〜200 Unicode code pointsで `Cc` を含まない。`image_url`・`link_url` はtrim後1〜2048 Unicode code pointsで、`SPEC-140` `SEC-WEB-026` のabsolute HTTPS URL（§41 `API-ADM-READ-004` の1の形）とする。反する値（空白だけの値とtrim後に空になる値を含む）は補正せず `400 VALIDATION_FAILED` とし、どのfieldも変更しない。切り詰め、U+FFFDへの置き換え、該当code pointの除去、Unicode正規化をしない。空白だけの `link_url` を `null` に変えない。`sort_order` は0〜2147483647の整数とし、それ以外（`null`、小数、文字列）は `400 VALIDATION_FAILED` とする。DBのCHECK（`SPEC-100` `DB-SAL-002`）は最後の防御であり、本検証の代わりにしない。Transport Idempotencyのrequest digest（§18.1 `API-IDM-005`）のbodyは検証・trim後の値とし、前後の空白だけが異なる要求は同じ内容とする。bodyの検証はRole + Capabilityの確認の後、対象の照会の前に行い、bodyの誤りは対象を照会せず、段階3（§24.1）を記録しない（§46.1 の1と同じ）。
- **Event（`UCR-110-032`）:** Sponsor Logoは当該Event（§26.1 `API-PUB-READ-002` と同じ前提）に属する。`API-ADM-CNT-017` は当該Eventの行だけを返し、Eventが0件なら `items: []` とする。`API-ADM-CNT-018` は当該Eventの行だけを対象とし、Eventが0件なら `404 RESOURCE_NOT_FOUND` とする。`API-ADM-CNT-019` はEventが0件なら `409 STATE_CONFLICT` とし、行・記録・Auditを作らない。Eventが2件以上の場合は §41 `API-ADM-READ-004` の2に従う。`API-ADM-CNT-020`・`021` は `logo_ref` で行を指定し、Eventの件数を判定しない。
- **Create（`UCR-110-032`）:** `API-ADM-CNT-019` は当該Eventに `state=DRAFT`、`published_at=NULL` の行を作り、省略した `link_url` は `null`、`sort_order` は `0` とする。成功は `201` で詳細（`API-ADM-CNT-018` と同形）を返す。Domainに作成の一意性はないので、記録の期限後・喪失後の再送は別のLogoを作りうる（§18.1 `API-IDM-010`）。
- **PATCH（`UCR-110-032`）:** 編集Fieldの省略は変更なしとする。`null` は `link_url` だけを受け付けて `NULL` にし、`display_name`・`image_url`・`sort_order` の `null` は `400 VALIDATION_FAILED` とする。編集Fieldがない（`expected_updated_at` だけの）要求は `400 VALIDATION_FAILED` とする。PATCHは `state` と `published_at` を変えない。
- **Ordering（`UCR-110-032`）:** Role + Capabilityの確認、query・body・pathの検証、段階3（§24.1）の後に、Idempotency-Keyの記録を判定する（§18.1。記録のINSERTの位置は `SPEC-100` `DB-IDM-002`）。
  - replay（`API-IDM-006` の2。同じkeyの同時要求のうち、`API-IDM-009` により先の要求のcommitを待って2になったものを含む）は、以下の判定（Eventの件数、current state、`expected_updated_at`、許可origin、NOOP）を行わず、行を変えず、記録とAuditを新たに書かず、`200` で記録が参照するLogoの現在の詳細を返す（`API-IDM-007`。§46.1 の4と同じ）。返す詳細は §41 `API-ADM-READ-004` の1・3で検査する。例えば、記録の期限内（`API-IDM-008`）であれば、作成の後にEventが2件以上になっても、成功の後に別の操作で `updated_at` が進んだりstateが変わったりしても、同じkeyの再送は `200` で現在の詳細を返す。期限後の同じkeyの要求は初回として判定する。
  - 同じkeyで別の内容の要求は、以下の判定を行わず `409 IDEMPOTENCY_KEY_REUSED`（`API-IDM-006` の3）とする。
  - 初回の `019`: (1) Eventが0件なら `409 STATE_CONFLICT`、2件以上なら `500 INTERNAL_ERROR`（§41 `API-ADM-READ-004` の2）。(2) `image_url` を許可originと照合し、外れれば `422 DOMAIN_RULE_VIOLATION`（設定の不正は「Allowed origin setting」）。(3) 作成する。
  - 初回の `020`・`021` は、対象の行を `FOR UPDATE` でlockし、lockした行のcurrent stateと `updated_at` で判定する。stateと `updated_at` を `WHERE` に入れた条件付きUPDATEは、lockの下での防御の層として併用してよい。
  - 初回の `020`: (1) 対象がなければ `404 RESOURCE_NOT_FOUND`。(2) current stateが `ARCHIVED` なら `409 STATE_CONFLICT`。(3) `expected_updated_at` が一致しなければ `409 STATE_CONFLICT`（形式と照合は §10、`SPEC-100` `DB-TIM-004`）。(4) Bodyに `image_url` があれば、その値（trim後）が現在の値と同じでも許可originと照合し、外れれば `422 DOMAIN_RULE_VIOLATION`。(5) 指定した編集Fieldの値（trim後）がすべて現在の値と同じなら「NOOP」とする。(6) それ以外は更新する（`updated_at` の進め方は `SPEC-100` `DB-TIM-004`）。
  - 初回の `021`: (1) 対象がなければ `404 RESOURCE_NOT_FOUND`。(2) current stateがactionの許可state（「Preconditions」の遷移）でなければ `409 STATE_CONFLICT`。current stateが既にactionの目標stateの場合を含み、別のkeyによる再送でも `409` とする（§46.1 の5(a) のNOOPは適用しない）。(3) `expected_updated_at` が一致しなければ `409 STATE_CONFLICT`。(4) `PUBLISH` は保存値を再検証する。`display_name`・`image_url`・`link_url`（`null` でない場合）の保存値をtrimせずに「Input」の規則で検査し（前後に空白のある保存値は規則を満たさない）、`image_url` のoriginを現在の許可originと照合する。反すれば `422 DOMAIN_RULE_VIOLATION` とする。(5) 遷移する。
- **NOOP（`UCR-110-032`）:** `020` のNOOPは、UPDATEせず `updated_at`・`published_at` を変えず、`200` で現在の詳細を返す。記録（§18.1）は、`API-IDM-004` の記録だけを書く最小のtransactionではなく、lockして判定したこのtransactionで、`NOOP` のAudit（`changed_fields` は空）とともに書く（`API-IDM-004` のただし書き）。`021` にNOOPはない。同じkeyで同じ内容の再送はNOOPではなく「Ordering」のreplayとして扱う。
- **Allowed origin setting（`UCR-110-032`）:** 許可originの照合が要る要求（`019`、`image_url` を含む `020`、`PUBLISH` の `021`）で、環境の許可originの設定（`SPEC-180` §13.2 `SPONSOR_IMAGE_ALLOWED_ORIGINS`）が不正な場合は、`503 TEMPORARY_UNAVAILABLE` とし、行・記録・Auditを残さない（fail closed）。空の設定は正しい設定であり、どの画像も `422 DOMAIN_RULE_VIOLATION` とする。照合が要らない要求（`image_url` を含まない `020`、`PUBLISH` 以外の `021`、`017`・`018`）は、設定の不正によらず処理する。`link_url` は許可originと照合しない。serverはURLを取得しない（`SEC-WEB-026`）。
- **`published_at`（`UCR-110-032`）:** `PUBLISH` は遷移のたびに `published_at` をtransactionの時刻（`transaction_timestamp()`）へ設定する（再公開でも設定し直す）。`UNPUBLISH`・`ARCHIVE`・`RESTORE_DRAFT` とPATCHは `published_at` を変えず、一度公開した行は `DRAFT`・`ARCHIVED` でも直近の公開時刻を保持する（§46.1 の6と同じ）。
- **DB / Audit:** mutation＋既存Public Contentの `PRIVILEGED_OPERATION` Auditは同一Transactionでcommitし、Audit失敗時はrollback。保存するのはActor／Operation ID／Logo Public Reference／変更Field名／Publication State before-after／結果だけ。名称・画像URL・リンクURL全文をAudit／logへコピーしない（`SPEC-160 OBS-AUD-006`）。画像の取得・存在確認をserverから行わない。Auditの内容（`UCR-110-032`）: `SPEC-160` §34 の必須項目に加え、`target_type=PUBLIC_CONTENT`、`target_ref`（`logo_ref`）、`before_state`・`after_state`（`019` は `before_state` なし・`after_state=DRAFT`、`020` は両方とも当該行のcurrent state、`021` は遷移の前後のstate）、`changed_fields`（`019` は `display_name`・`image_url`・`link_url`・`sort_order`、`020` は実際に値〔trim後〕が変わったFieldの名前だけ、`021` は `state`、`PUBLISH` は `state` と `published_at`。NOOPは空）、`audit_result`（作成・更新・遷移は `COMMITTED`、`020` のNOOPは `NOOP`）とし、`safe_change_summary` は `{}` とする。Idempotency-Key、`expected_updated_at` の値もAudit・logへコピーしない。NOOPでもAuditの書込みが失敗した場合はtransaction全体をrollbackし、記録（§18.1）も残らず、同じkeyの再送は初回の要求として判定し直す（`API-IDM-004`）。Sponsor Logoの管理Operationのauthenticated rejection（`SPEC-160` §37）は、Capabilityの拒否（`SPEC-160` §36.3）を指す。認可を通った後の `400`・`404`・`409`・`422`・`503` ではAuditを書かない（業務の変更がなく、結果は応答とlogで分かる）。同じkeyのreplayは新しいAuditを書かない。§41 `API-ADM-READ-004` の `500` は同項の4に従う。
- **Trace:** `FR-PUB-011,015`, `FR-ADM-018〜020`, `BR-EVT-005`, `SPEC-100 DB-SAL-002`, `PG-ADM-027`。

## 48. Role Assignment manage

Capability `role_assignment.manage`。

### API-ADM-ROL-001 — Role Assignment list

- `GET /api/v1/admin/role-assignments`
- **Capability:** `role_assignment.manage`
- **Query:** §48.3 `roleAssignmentListQuery`。
- **Response 200:** list envelope。各itemは次の **Role Assignment summary**（`UCR-110-024`）とする。ROL-002 / ROL-003 の応答も同じobjectを返す。

  `{ role_assignment_ref: uuid, target_profile_ref: uuid, role: "STAFF" | "ADMINISTRATOR", state: "ACTIVE" | "REVOKED", granted_at: isoUtc, revoked_at: isoUtc | null, granted_by_profile_ref: uuid | null, revoked_by_profile_ref: uuid | null }`

  - すべてのkeyを常に返す（strict object）。`target_profile_ref` は対象のBusiness ProfileのPublic Reference。
  - safe actor summaryは、付与者（`granted_by_profile_ref`）と解除者（`revoked_by_profile_ref`）のBusiness Profile Public Referenceだけとする。Email、表示名、Auth Subject、Internal IDは返さない。付与者が記録されていない行（`SPEC-150` §20 の初期Administrator bootstrapなど、通常APIの外で作られた行）は `granted_by_profile_ref: null`。`state=ACTIVE` の行は `revoked_at` と `revoked_by_profile_ref` が `null`。
- **Trace:** `FR-ADM-001`, `PG-ADM-021`, `DB-AUTH-002`.

### API-ADM-ROL-002 — Grant Role Assignment

- `POST /api/v1/admin/role-assignments`
- **Capability:** `role_assignment.manage`; **Idempotency-Key:** required
- **Body:** `{ "target_profile_ref": "uuid", "role": "STAFF|ADMINISTRATOR" }`。strict object。Client permission union / capability checkbox値は受け取らない。
- **DB:** target Profile relationを解決; assignment `FOR UPDATE`; Administrator set変更時は`SPEC-100`のadvisory lock; active partial unique `ux_role_assignments_profile_role_active`。
- **Conflicts:** duplicate active assignmentは2件目を作らず既存resultへ収束する。self `ADMINISTRATOR` grant / last-administrator loss / target mismatchは通常操作で成立させない（`AR-ROLE-004〜009`）。応答は次のとおりとする（`UCR-110-024`）。
  - 同じProfile・同じRoleの `ACTIVE` なassignmentが既にある場合（別の `Idempotency-Key`、partial uniqueの競合で負けた場合を含む）は、2件目を作らず、`200` で既存のassignmentのsummaryを返す（§52 の existing assignment reuse）。`409` にはしない。
  - Actor自身のBusiness Profileを対象とする付与は、Roleを問わず `403 AUTHORIZATION_DENIED`（`details: null`）とする（`SPEC-140` `SEC-AZ-011`、`SPEC-060` Acceptance 7。`AR-ROLE-008` の `ADMINISTRATOR` を含む）。
  - 対象のBusiness Profileが存在しない場合と、対象にNeon AuthのAuth Identity（`auth_read.identity_directory` の行）がない場合は `404 RESOURCE_NOT_FOUND`（`SPEC-060` §22.2、`SPEC-130` §39.4 の target mismatch / stale ref）。Email確認済みかは付与の条件にしない。
  - `ADMINISTRATOR` の付与は `SPEC-100` §14.2 のadvisory lockを取る（`STAFF` の付与は取らない）。付与のtransactionの中で（`ADMINISTRATOR` の付与はlockの後に）、Actor自身の `ADMINISTRATOR` assignmentが今も `ACTIVE` かを再評価し、`ACTIVE` でなければ `403 AUTHORIZATION_DENIED`（`details: null`）とする（`AR-ROLE-005`、`SPEC-170` §30）。
  - **判定の順序:** 上の条件が重なる場合は、(1) 対象のBusiness Profile・Auth Identityがない（`404`）、(2) Actor自身が対象（`403`）、(3) Actorの再評価（`403`。`ADMINISTRATOR` はadvisory lockを取った後）、(4) 同じProfile・Roleの `ACTIVE` なassignmentがある（`200` の既存結果）、(5) 新規作成（`201`）の順に判定し、最初に当たったものを返す。権限による拒否を、状態による既存結果より先に判定する。同じ `Idempotency-Key` のreplayは §18.1 のとおり。
- **Response 201:** created assignment summary（new）、または200 existing active assignment（replay、および上のduplicate）。
- **Audit:** assignment ref、target profile ref、role、result。
- **Trace:** `FR-ADM-001`, `AR-ROLE-004〜015`, `ADM-ROL-001〜003`, `DB-AUTH-002`.

### API-ADM-ROL-003 — Deactivate Role Assignment

- `POST /api/v1/admin/role-assignments/{role_assignment_ref}/deactivate`
- **Capability:** `role_assignment.manage`; **Idempotency-Key:** required
- **Body:** `{}`。target state、Role、Capability、解除者の値を受け取らない（§54。`UCR-110-026`）。
- **Precondition:** current `ACTIVE`。already `REVOKED` replayは200 existing result。
- **Effects:** assignment `ACTIVE -> REVOKED`; 次privileged requestからCapability失効。Session / ownership data自体は削除しない。
- **Forbidden:** self `ADMINISTRATOR` revoke / last active Administrator lossを通常UIで成立させない。
- **Conflicts:** `409 STATE_CONFLICT` / `403 AUTHORIZATION_DENIED`。どちらを返すかは次のとおりとする（`UCR-110-024`）。
  - pathの `role_assignment_ref` に該当するassignmentがない場合は `404 RESOURCE_NOT_FOUND`。
  - Actor自身のBusiness Profileのassignmentの解除は、Roleを問わず `403 AUTHORIZATION_DENIED`（`details: null`）。
  - 解除のtransactionの中で、Actor自身の `ADMINISTRATOR` assignmentが今も `ACTIVE` かを再評価し、`ACTIVE` でなければ `403 AUTHORIZATION_DENIED`（`details: null`）とする（`AR-ROLE-005`、`SPEC-170` §30）。
  - `ADMINISTRATOR` の解除は `SPEC-100` §14.2 のadvisory lockを取り（`STAFF` の解除は取らない）、lockの中で上のActorの再評価を行った後、対象を除いた `ACTIVE` な `ADMINISTRATOR` が1件以上あるかを再評価する。0件なら（最後の有効Administratorを失わせる解除）`409 STATE_CONFLICT`（`details: null`）とする。どちらの拒否でもassignmentを変えない。
  - 既に `REVOKED` の場合は、上のPreconditionのとおり `200` で既存の結果を返す。
  - **判定の順序:** 上の条件が重なる場合は、(1) assignmentがない（`404`）、(2) Actor自身のassignment（`403`。既に `REVOKED` でも）、(3) Actorの再評価（`403`。`ADMINISTRATOR` はadvisory lockを取った後）、(4) 既に `REVOKED`（`200` の既存結果）、(5) `ADMINISTRATOR` の最後の有効Administrator（`409`）、(6) 解除（`200`）の順に判定し、最初に当たったものを返す。権限による拒否を、状態による既存結果と `409` より先に判定する。同じ `Idempotency-Key` のreplayは §18.1 のとおり。
- **Response 200:** updated assignment summary（`state=REVOKED`）、またはreplay existing result。
- **Audit:** assignment ref、target profile ref、role、from / to state、result。
- **Trace:** `FR-ADM-001`, `AR-ROLE-004〜015`, `DB-AUTH-002`.

## 48.1 Entry Ticket Offering manage

Capability `entry_sales.manage`（`SPEC-060 AR-ROLE-016〜018`）。通常Administrator operationであり、`tickets.manage.read` / `recovery.exception.execute` を代替authorityとして使用しない。`SPEC-130 §31`のoperational fields / safety semanticsをHTTPへ写像する。

**保存値（`UCR-110-028`）:** `API-ADM-ENT-SALES-001`〜`003` は、DBから読んだ行がそのOperationの応答schema（§16、`SPEC-190` `DEV-API-003`）を満たさない場合に、応答全体を `500 INTERNAL_ERROR`（`retryable: false`、`details: null`）とする（§21 の「予期しない内部失敗」。§41 `API-ADM-READ-004` の1と同じ考え方）。応答schemaは形と不変条件だけを検査する。時刻が有限で §10 の形式で表せること（`infinity`・`-infinity` と、UTCで年0001〜9999の外を含めない）、ミリ秒へ切り捨てた期間（sales period、両方の値がある場合のcheck-inの期間）で開始が終了より後でないこと、`held_quantity + committed_quantity` が `sales_capacity` 以下であることを含む。応答に含まれない列（一覧のitemの `checkin_opens_at`・`checkin_closes_at`・`updated_at`、`created_at`）は検査しない。ただし、一覧の次のpageのcursorを作る行の `created_at` を §10 の形式で表せない場合は、同じく `500` とする。

- 一覧（`001`）は、pageの行が1行でも応答schemaを満たさなければ、その行を除かずに応答全体を `500` とする。
- `003` は、判定（§18.1、`404`、`409`、`422`）を通った後、返す詳細を同じtransactionの中でcommitの前に応答schemaで検査し、満たさなければrollbackして、行の変更、Transport Idempotencyの記録（§18.1）、Auditを残さない（値が変わらない要求も同じ）。Bodyが応答schemaを満たさない値をすべて範囲内の値で上書きし、返す詳細が応答schemaを満たす変更は、通常どおり `200` とする（その値をAPIで直せる）。同じ `Idempotency-Key` のreplayで返す行が応答schemaを満たさない場合も `500` とし、新しいcommitをしない。
- これらの `500` では、別のtransactionでもAuditを書かない。Clientの再試行では直らない保存値の不整合であり、`409`・`503` や新しいerror codeに変換しない。
- このような値を初期データの投入（`SPEC-100` §13.5）で保存させない規則は、本節の範囲外とする（別のUCRで扱う）。

### API-ADM-ENT-SALES-001 — Entry Ticket Offering list

- `GET /api/v1/admin/entry-offerings`
- **Auth:** verified Identity + active `ADMINISTRATOR`; **Capability:** `entry_sales.manage`
- **Query:** §48.3 `entryOfferingListQuery`。
- **Response 200:** list envelope。各itemは`offering_ref`, `name`, `unit_price`（§11 Money）, `sales_starts_at`, `sales_ends_at`（sales period。isoUtc）, `sale_control_state`, `sales_capacity`, `held_quantity`, `committed_quantity`, `purchase_limit`（`UCR-110-028`）。counterは0以上の整数。
- **Sort:** `created_at DESC, public_ref DESC`。
- **Trace:** `FR-ADM-014`, `PG-ADM-006`.

### API-ADM-ENT-SALES-002 — Entry Ticket Offering detail

- `GET /api/v1/admin/entry-offerings/{offering_ref}`
- **Capability:** `entry_sales.manage`
- **Response 200:** `offering_ref`, `name`, `description`, `unit_price`, `sales_starts_at`, `sales_ends_at`, `sale_control_state`, `sales_capacity`, `held_quantity`, `committed_quantity`, `purchase_limit`, `checkin_opens_at`, `checkin_closes_at`, `updated_at`。
- **404:** unknown ref。`held_quantity` / `committed_quantity`はread-only counter。`unit_price` は §11 Money、日時はisoUtc。`description`・`checkin_opens_at`・`checkin_closes_at` は `null` になりうる（`UCR-110-028`）。
- **Trace:** `FR-ADM-014`, `PG-ADM-006`, `SPEC-130 §31.1`.

### API-ADM-ENT-SALES-003 — Update Entry Ticket Offering sales conditions

- `PATCH /api/v1/admin/entry-offerings/{offering_ref}`
- **Auth:** verified Identity + active `ADMINISTRATOR`; **Capability:** `entry_sales.manage`
- **Idempotency-Key:** required
- **Body allowlist:** `name`, `description`, `unit_amount`, `currency`, `sales_starts_at`, `sales_ends_at`, `sale_control_state`（`ENABLED|SUSPENDED`）, `sales_capacity`, `purchase_limit`, `checkin_opens_at`, `checkin_closes_at`, `expected_updated_at`（optional）。
- **Body types（`UCR-110-028`）:** `name` は string（下記Name）。`description` は string または `null`（`null` で値を消す。trimしない。well-formedでない値とU+0000を含む値は拒否する）。`unit_amount` はJSONの整数（下記Unit amount。文字列・小数は拒否）。`currency` は `^[A-Z]{3}$`。日時のfield（`sales_starts_at`・`sales_ends_at`・`checkin_opens_at`・`checkin_closes_at`・`expected_updated_at`）は、いずれもisoUtc（§10 の `YYYY-MM-DDTHH:mm:ss.sssZ`。ミリ秒3桁と `Z` の形だけを受け、offset付き・他の桁数の値は拒否する）とし、年は0001〜9999に限る（`0000-01-01T00:00:00.000Z` などの年0000の値は拒否する）。`sales_starts_at` / `sales_ends_at` は日時。`sale_control_state` は `ENABLED|SUSPENDED`。`sales_capacity` は0以上2,147,483,647以下、`purchase_limit` は1以上2,147,483,647以下の整数。`checkin_opens_at` / `checkin_closes_at` は日時または `null`（`null` で値を消す）。`expected_updated_at` は日時（`null` は不可）。`description`・`checkin_opens_at`・`checkin_closes_at` 以外のfieldの `null` は拒否する。編集field（`expected_updated_at` 以外）が1つもないbodyも拒否する。違反はいずれも `400 VALIDATION_FAILED` とし、どのfieldも変更しない。
- **Zod:** strict object。`held_quantity` / `committed_quantity` / Internal ID / Event ID / Client price authorityを受け取らない。`sales_starts_at < sales_ends_at`、`checkin_opens_at < checkin_closes_at`（both non-null）。この2つは、両方のfieldがbodyにある場合にZodで検証し、違反は `400 VALIDATION_FAILED` とする。
- **Preconditions / conflicts:** 判定の順序は、Transport Idempotency（replay、`409 IDEMPOTENCY_KEY_REUSED`）→ 対象のOfferingがない `404` → `expected_updated_at` の不一致 `409 STATE_CONFLICT` → `422 DOMAIN_RULE_VIOLATION`（期間 → 定員 → 通貨）→ 成功とする（`UCR-110-028`）。
  - `expected_updated_at`（optional）は、lockした行の `updated_at` をミリ秒へ切り捨てた値と比べ、一致しなければ `409 STATE_CONFLICT` とする。`updated_at` は、本Operationの更新に限らず、購入の開始・解放・確定による `held_quantity` / `committed_quantity` の更新でも、millisecondへ切り捨てた表記で前値より必ず進む（§10、`SPEC-100` `DB-TIM-004`）。値が変わらない要求では行を更新せず、`updated_at` を進めない。本Operationを含むartifactのdeployとrollbackは `DB-TIM-004` の条件に従う。concurrent updateの `409 STATE_CONFLICT` は、`expected_updated_at` で検出した場合の応答である。`expected_updated_at` のない要求は行のlockで直列に処理し、後に処理した要求の値が残る。
  - 期間: lockした行の現在の値とbodyの値を合わせた値で、`sales_starts_at < sales_ends_at` と、両方がnon-nullの場合の `checkin_opens_at < checkin_closes_at` を再評価する。片方だけをbodyで送り、現在の値と合わせて違反になる場合は `422 DOMAIN_RULE_VIOLATION`（`details: null`）とする。`checkin_*` の片方を `null` にして他方だけが値を持つ状態は受け付ける（`SPEC-100` §15.1 のCHECKと同じ）。
  - 定員: `sales_capacity >= held_quantity + committed_quantity` を、lockした後に読んだcounterでserver-sideで再評価する。違反は`422 DOMAIN_RULE_VIOLATION`。`BR-SAL-008`を維持。
  - 値が1つも変わらない要求（現在の値と同じ値だけを送った要求）は、行（`updated_at` を含む）を更新せず、`200` で現在のOfferingを返す。Transport Idempotencyの記録とNOOPのAudit（`SPEC-160` `UCR-160-008`）は、記録だけの最小のtransactionを置かず、NOOPを判定したtransactionで書く。Auditまたは記録の書込みが失敗した場合はそのtransaction全体をrollbackし、記録もAuditも残さない（§18.1 `API-IDM-004` の例外）。
- **DB:** Offering row `FOR UPDATE`; counter / current period再評価; conditional update; `held + committed <= sales_capacity` CHECK fallback。行としてlockするのは対象のOffering 1行だけとする。Bodyに `currency` がある場合は、Offeringの `FOR UPDATE` の前に `pg_advisory_xact_lock(hashtext('app:initial-data-seed'))` を取得する（下記Currency）。lockと再評価の後に発生したCHECK違反（`23514`）は判定の欠陥であり、§50 に従い入力の誤り（`400` / `422`）へ変換しない。
- **Unit amount（`UCR-030-006`）:** Bodyに `unit_amount` がある場合、通貨の最小単位で0以上99,999,999以下の整数（`SPEC-030` `BR-SAL-011` の金額の上限）でなければ `400 VALIDATION_FAILED` とし、どのfieldも変更しない。上限へ切り詰めない。DBのCHECK（`SPEC-100` `DB-MNY-003`）は最後の防御であり、本検証の代わりにしない。既存のOrder Item Snapshotの単価とOrderの合計は変えない（`BR-SAL-002`）。
- **Name（`UCR-030-005`）:** Bodyに `name` がある場合、ECMAScript `String.prototype.trim()` 相当で前後の空白を除いてから `SPEC-030` `BR-SAL-010` の規則（空でない、well-formed、1〜200 Unicode code points、`Cc` を含まない）で検証し、trim後の値を保存する。反する値（空白だけの値と `null` を含む）は `400 VALIDATION_FAILED` とし、どのfieldも変更しない。切り詰め、置換文字（U+FFFD）への置き換え、該当code pointの除去で補正しない。DBのCHECK（`SPEC-100` `DB-SAL-003`）は最後の防御であり、本検証の代わりにしない。既存のOrder Item Snapshotの名称は変えない（`BR-SAL-002`）。
- **Currency（`UCR-030-002`）:** Bodyに `currency` があり、その値が当該Eventの他の販売設定（対象の行を除くEntry Ticket Offering、Karaoke Sales Configuration、Goods）のいずれの `currency` とも一致しない場合は、`422 DOMAIN_RULE_VIOLATION` とし、どのfieldも変更しない（`SPEC-030` `BR-SAL-009`）。他の販売設定の `currency` が揃っていれば、それと異なる値への変更を拒否する。他の販売設定に `currency` が2種類以上ある（規則に反した混在。`SPEC-030` §28 `UCR-030-002`）場合は、そのいずれかと同じ値への変更を受け付け、販売設定を1件ずつ同じ `currency` へ揃えて回復できるようにする。Bodyに `currency` がある場合は、対象の行を `FOR UPDATE` する前に、初期データの投入（`SPEC-100` §13.5 `DB-SEED-002`）と同じ `pg_advisory_xact_lock(hashtext('app:initial-data-seed'))` を同じtransactionで取得し、投入（販売設定の最初の行を作る唯一の経路）と直列化する。他の販売設定は、そのlockと対象の行の `FOR UPDATE` の後に同じtransactionで読む（他の販売設定の行はlockしない）。他の販売設定がなければ、`currency` の値を他と比べない。Bodyに `currency` がない変更では本検証を行わず、advisory lockも取らない。Bodyの `currency` が対象の行の現在の値と同じ場合も、本検証を行う（`UCR-110-028`）。
- **Effect:** 新規purchase判定へ反映。既存Order Item snapshotを遡及変更しない（`BR-SAL-002`）。
- **Transaction:** 成功（値の変更と、値が変わらない要求）はsingle DB transactionとし、行の変更、Transport Idempotencyの記録（§18.1）、Auditを同じcommitで確定する。認可の後の `409 STATE_CONFLICT`・`422 DOMAIN_RULE_VIOLATION` の拒否は、業務のtransactionをrollbackした後に、短い専用transaction（`SPEC-160` §36.3・§37）でAuditだけを書く。External callなし。
- **Response 200:** updated Offering（`API-ADM-ENT-SALES-002`と同形、read-only counterを含む）。
- **Audit:** `SPEC-160` §35・§37 に従う（`UCR-160-008`）。offering ref、changed field names（値は含めない）、`sale_control_state` の前後、`sales_capacity` の前後とlockした時点の `held_quantity` / `committed_quantity`、result。値が変わらない成功は `NOOP`、`409 STATE_CONFLICT` と `422 DOMAIN_RULE_VIOLATION` の拒否も記録する。
- **Trace:** `FR-ADM-014,020`, `BR-SAL-001,002,004,008`, `SPEC-130 §31.2`, `app.entry_ticket_offerings`, `held_quantity + committed_quantity <= sales_capacity` CHECK.

## 48.2 Karaoke Sales Configuration manage

Capability `karaoke_sales.manage`（`SPEC-060 AR-ROLE-016〜018`）。`karaoke_slots.manage`とは独立であり、本節のoperationをSlot individual state editorとして使用しない（`ADM-KRK-009` / `AR-ROLE-017`）。`SPEC-130 §32`をHTTPへ写像する。

### API-ADM-KRK-SALES-001 — Karaoke Sales Configuration list

- `GET /api/v1/admin/karaoke/sales-configurations`
- **Capability:** `karaoke_sales.manage`
- **Query:** §48.3 `karaokeSalesConfigListQuery`。
- **Response 200:** list envelope。各itemは`sales_configuration_ref`, `name`, `unit_price`, sales period, `sale_control_state`, `purchase_limit`。
- **Sort:** `created_at DESC, public_ref DESC`。
- **Trace:** `FR-ADM-015`, `PG-ADM-012`.

### API-ADM-KRK-SALES-002 — Karaoke Sales Configuration detail

- `GET /api/v1/admin/karaoke/sales-configurations/{sales_configuration_ref}`
- **Capability:** `karaoke_sales.manage`
- **Response 200:** `sales_configuration_ref`, `name`, `unit_price`, `sales_starts_at`, `sales_ends_at`, `sale_control_state`, `purchase_limit`, `standard_usage_minutes`（=15 read-only）, `standard_maintenance_minutes`（=5 read-only）, `updated_at`。
- **404:** unknown ref。
- **Trace:** `FR-ADM-015`, `PG-ADM-012`, `SPEC-130 §32.1`.

### API-ADM-KRK-SALES-003 — Update Karaoke Sales Configuration sales conditions

- `PATCH /api/v1/admin/karaoke/sales-configurations/{sales_configuration_ref}`
- **Capability:** `karaoke_sales.manage`; **Idempotency-Key:** required
- **Body allowlist:** `name`, `unit_amount`, `currency`, `sales_starts_at`, `sales_ends_at`, `sale_control_state`（`ENABLED|SUSPENDED`）, `purchase_limit`, `expected_updated_at`（optional）。
- **Zod:** strict object。`standard_usage_minutes` / `standard_maintenance_minutes` / Slot state / Internal IDを受け取らず、送信された場合は`400 VALIDATION_FAILED`。
- **Preconditions:** `sales_starts_at < sales_ends_at`。current Slot / Hold / Reservation / Ticket / Order snapshotを暗黙変更しない。
- **Conflicts:** `409 STATE_CONFLICT` / `422 DOMAIN_RULE_VIOLATION`。
- **DB:** Sales Configuration row `FOR UPDATE`; conditional update。
- **Unit amount（`UCR-030-006`）:** Bodyに `unit_amount` がある場合、通貨の最小単位で0以上99,999,999以下の整数（`SPEC-030` `BR-SAL-011` の金額の上限）でなければ `400 VALIDATION_FAILED` とし、どのfieldも変更しない。上限へ切り詰めない。DBのCHECK（`SPEC-100` `DB-MNY-003`）は最後の防御であり、本検証の代わりにしない。既存のOrder Item Snapshotの単価とOrderの合計は変えない（`BR-SAL-002`）。
- **Name（`UCR-030-005`）:** Bodyに `name` がある場合、ECMAScript `String.prototype.trim()` 相当で前後の空白を除いてから `SPEC-030` `BR-SAL-010` の規則（空でない、well-formed、1〜200 Unicode code points、`Cc` を含まない）で検証し、trim後の値を保存する。反する値（空白だけの値と `null` を含む）は `400 VALIDATION_FAILED` とし、どのfieldも変更しない。切り詰め、置換文字（U+FFFD）への置き換え、該当code pointの除去で補正しない。DBのCHECK（`SPEC-100` `DB-SAL-003`）は最後の防御であり、本検証の代わりにしない。既存のOrder Item Snapshotの名称は変えない（`BR-SAL-002`）。
- **Currency（`UCR-030-002`）:** Bodyに `currency` があり、その値が当該Eventの他の販売設定（対象の行を除くEntry Ticket Offering、Karaoke Sales Configuration、Goods）のいずれの `currency` とも一致しない場合は、`422 DOMAIN_RULE_VIOLATION` とし、どのfieldも変更しない（`SPEC-030` `BR-SAL-009`）。他の販売設定の `currency` が揃っていれば、それと異なる値への変更を拒否する。他の販売設定に `currency` が2種類以上ある（規則に反した混在。`SPEC-030` §28 `UCR-030-002`）場合は、そのいずれかと同じ値への変更を受け付け、販売設定を1件ずつ同じ `currency` へ揃えて回復できるようにする。他の販売設定は、対象の行を `FOR UPDATE` した同じtransactionで読む。他の販売設定がなければ、`currency` の値を他と比べない。Bodyに `currency` がない変更では本検証を行わない。
- **Effect:** 新規availability / purchase startへ反映。標準15 + 5 cycleをAdmin UIから変更しない。
- **Response 200:** updated Sales Configuration（`API-ADM-KRK-SALES-002`と同形、15 / 5 read-onlyを含む）。
- **Audit:** sales_configuration ref、changed field names、result。
- **Trace:** `FR-ADM-015,020`, `BR-SAL-001,002,004`, `SPEC-130 §32.2`, `ADM-KRK-009`.

## 48.3 Administrator list query allowlist

各Admin listは以下のZod schemaのallowlist queryだけを受け、strict（`.strict()`相当）で未知parameterを拒否する。`sort` / `order_by` / raw SQL / offset / arbitrary columnは定義しない。日時rangeは`from` inclusion / `to` inclusionとする。`z.string().datetime()` の項目（`*_from` / `*_to`）はUTC instantとして受け、serverは入力のinstantそのものを両端に含めて比較し、`Asia/Tokyo` の業務日へ広げない。入力の小数秒がDBの精度（`timestamptz` のmicrosecond）より細かい場合は、`from` をmicrosecondへ切り上げ、`to` をmicrosecondへ切り下げてから比較する。DBが表せる時刻について入力のinstantどおりの比較結果にし、丸めで範囲を広げない（例えば `to=2026-12-22T14:59:59.9999999Z` は `14:59:59.999999Z` として比べ、`15:00:00Z` の行を含めない）。§12 `API-QRY-005` の「正規化したfilterの値」は、この切り上げ・切り下げの後の値（microsecondまでのUTC instant）とし、cursorはその値に結び付ける。丸めの後の値が同じ入力（例えば `to` の `2026-12-22T14:59:59.9999990Z` と `2026-12-22T14:59:59.9999999Z`）は同じfilterとして既発行のcursorを受け付け、丸めの後の値が異なる入力はfilterの不一致として `400 VALIDATION_FAILED` とする。`from` が `to` より後の場合（上の切り上げ・切り下げの後に後になる場合を含む）は、cursorを含む他の検証（cursorのfilterの不一致を `400 VALIDATION_FAILED` とする §12 `API-QRY-005` を含む）をすべて通過したときに限り、`400` にせず該当なしのpageを返す。`Asia/Tokyo` の業務日での絞り込みは、Webがその日の始まり（00:00:00.000000）と終わり（23:59:59.999999）を `Asia/Tokyo` で求め、UTC instantへ変換して `from` / `to` に送る（`SPEC-130` §51）。Date-onlyの項目（§48.3.3 `usage_date`）は §10 のとおりserverが `Asia/Tokyo` の業務日として解釈する（`UCR-110-025`）。Public Reference boundはすべて §9 のrequest用schema（`publicRefInput`。大文字・小文字を区別せずに受け付けて小文字へ正規化し、nil UUID・max UUIDを含むcanonical UUIDでない値を `400 VALIDATION_FAILED` とする）。

各schemaは単一のcomplete canonical sort tupleを持ち、その全sort keyは`SPEC-100`に実在するcolumn / `SPEC-130`が定義した意味からなる。`cursor`は選択されたsort modeのsort key + `public_ref`をserver-signedにencodeし（§12 `API-QRY-005`）、modeを切り替えた場合はcursorを破棄して先頭pageを再取得する。

共通:

```ts
const pageQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().min(1).max(512).optional(),
};
```

### 48.3.1 Order (`API-ADM-ORD-001`, `orderListQuery`)

```ts
z.object({
  order_ref: publicRefInput.optional(),
  purpose: z.enum(["ENTRY_TICKET_PURCHASE", "KARAOKE_PURCHASE", "GOODS_PURCHASE", "ENTRY_GOODS_PURCHASE"]).optional(),
  state: z.enum(["PREPARED", "AWAITING_PAYMENT", "CONFIRMED", "PAYMENT_FAILED", "CANCELED", "EXPIRED", "REVIEW_REQUIRED"]).optional(),
  refund_state: z.enum(["REQUESTED", "PENDING", "SUCCEEDED", "FAILED", "REVIEW_REQUIRED"]).optional(),
  customer_profile_ref: publicRefInput.optional(),
  created_from: z.string().datetime().optional(),
  created_to: z.string().datetime().optional(),
  ...pageQuery,
}).strict();
```

Sort: `created_at DESC, public_ref DESC`。

### 48.3.2 Entry Ticket (`API-ADM-TKT-001`, `entryTicketListQuery`)

```ts
z.object({
  ticket_ref: publicRefInput.optional(),
  state: z.enum(["VALID", "USED", "CANCELED", "EXPIRED"]).optional(),
  offering_ref: publicRefInput.optional(),
  order_ref: publicRefInput.optional(),
  owner_profile_ref: publicRefInput.optional(),
  checkin: z.enum(["USED", "UNUSED"]).optional(),
  issued_from: z.string().datetime().optional(),
  issued_to: z.string().datetime().optional(),
  ...pageQuery,
}).strict();
```

Sort: `issued_at DESC, public_ref DESC`（`app.entry_tickets.issued_at`）。

### 48.3.3 Karaoke Slot (`API-ADM-KRK-008`, `karaokeSlotListQuery`)

```ts
z.object({
  state: z.enum(["AVAILABLE", "HELD", "SOLD", "SALES_STOPPED"]).optional(),
  exclusive_scope_ref: publicRefInput.optional(),
  sales_configuration_ref: publicRefInput.optional(),
  usage_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  usage_from: z.string().datetime().optional(),
  usage_to: z.string().datetime().optional(),
  ...pageQuery,
}).strict();
```

Sort: `usage_start ASC, public_ref ASC`。

### 48.3.4 Karaoke Reservation (`API-ADM-KRK-001`, `karaokeReservationListQuery`)

```ts
z.object({
  reservation_ref: publicRefInput.optional(),
  state: z.enum(["CONFIRMED", "CANCELED"]).optional(),
  slot_ref: publicRefInput.optional(),
  order_ref: publicRefInput.optional(),
  customer_profile_ref: publicRefInput.optional(),
  usage_from: z.string().datetime().optional(),
  usage_to: z.string().datetime().optional(),
  ticket_state: z.enum(["VALID", "USED", "CANCELED", "EXPIRED"]).optional(),
  order: z.enum(["CREATED_DESC", "USAGE_START_ASC"]).default("CREATED_DESC"),
  ...pageQuery,
}).strict();
```

Sort tuple（modeごとに厳密に対応。`usage_from` / `usage_to`は`app.karaoke_reservations.usage_start_snapshot`を範囲評価する）:

- `CREATED_DESC`（default）: `created_at DESC, public_ref DESC`（`app.karaoke_reservations.created_at`）。新規予約作成順。`SPEC-130 §51.4` default。
- `USAGE_START_ASC`: `usage_start_snapshot ASC, public_ref ASC`（`app.karaoke_reservations.usage_start_snapshot`）。Schedule-specific view。`SPEC-130 §51.4` schedule view。

`cursor`は`order` modeへbindし、mode変更時はcursorを破棄する。

### 48.3.5 Goods (`API-ADM-GDS-002`, `goodsListQuery`)

```ts
z.object({
  goods_ref: publicRefInput.optional(),
  sale_control_state: z.enum(["ENABLED", "SUSPENDED"]).optional(),
  ...pageQuery,
}).strict();
```

Sort: `created_at DESC, public_ref DESC`（`app.goods.created_at`）。Clientからの任意name sortは受けない。

### 48.3.6 Goods Handoff (`API-ADM-HOF-001`, `goodsHandoffListQuery`)

```ts
z.object({
  handoff_ref: publicRefInput.optional(),
  state: z.enum(["PENDING", "COMPLETED", "VOID"]).optional(),
  goods_ref: publicRefInput.optional(),
  customer_profile_ref: publicRefInput.optional(),
  created_from: z.string().datetime().optional(),
  created_to: z.string().datetime().optional(),
  completed_from: z.string().datetime().optional(),
  completed_to: z.string().datetime().optional(),
  ...pageQuery,
}).strict();
```

Sort: `created_at DESC, public_ref DESC`。

### 48.3.7 Role Assignment (`API-ADM-ROL-001`, `roleAssignmentListQuery`)

```ts
z.object({
  role: z.enum(["STAFF", "ADMINISTRATOR"]).optional(),
  state: z.enum(["ACTIVE", "REVOKED"]).optional(),
  target_profile_ref: publicRefInput.optional(),
  granted_from: z.string().datetime().optional(),
  granted_to: z.string().datetime().optional(),
  ...pageQuery,
}).strict();
```

Sort: `granted_at DESC, public_ref DESC`。

### 48.3.8 Consistency Review (`API-ADM-REC-001`, `consistencyReviewListQuery`)

`reason_category`は`SPEC-150 §43`のcanonical reason codeだけをallowlistする。

```ts
z.object({
  resolution: z.enum(["UNRESOLVED", "RESOLVED", "ALL"]).default("UNRESOLVED"),
  reason_category: z.enum([
    "AUTH_PROFILE_RELATION_INCONSISTENT", "ROLE_ADMIN_SET_INCONSISTENT",
    "PAY_CHECKOUT_RESULT_UNRESOLVED", "PAY_BINDING_INCONSISTENT",
    "PAY_CONFIRMATION_INCONSISTENT", "PAY_LATE_SUCCESS_RESOURCE_REUSED",
    "REFUND_RESULT_UNRESOLVED", "REFUND_DOMAIN_CANCELLATION_INCOMPLETE",
    "WEBHOOK_CORRELATION_UNRESOLVED", "ENT_OFFERING_COUNTER_INCONSISTENT",
    "TQR_TOKEN_CORRELATION_INCONSISTENT",
    "TQR_KEY_MIGRATION_FAILED", "TQR_CHECKIN_STATE_INCONSISTENT",
    "KRK_HOLD_SLOT_INCONSISTENT", "KRK_RESERVATION_TICKET_INCONSISTENT",
    "GDS_INVENTORY_COUNTER_INCONSISTENT", "GDS_HANDOFF_STATE_INCONSISTENT",
    "EML_NOTIFICATION_CAUSE_INCONSISTENT", "EML_PROVIDER_RESULT_UNRESOLVED",
    "EML_RECIPIENT_RELATION_INCONSISTENT", "EML_RENDER_CONTEXT_INVALID",
    "EML_WEBHOOK_UNMATCHED", "SECURITY_KEY_VERSION_INCONSISTENT",
  ]).optional(),
  related_resource_ref: publicRefInput.optional(),
  opened_from: z.string().datetime().optional(),
  opened_to: z.string().datetime().optional(),
  ...pageQuery,
}).strict();
```

Sort: `opened_at ASC, public_ref ASC`（`app.consistency_review_cases.opened_at`）。`resolution`はphysical predicate（`resolved_at IS NULL` / `IS NOT NULL` / 全件）の選択でありDomain Stateではない。sort tupleは全resolution値で同一。

### 48.3.9 FAQ list (`API-ADM-CNT-003`, `faqListQuery`)

```ts
z.object({
  state: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
  ...pageQuery,
}).strict();
```

Sort: `sort_order ASC, public_ref ASC`（`app.faq_items.sort_order`、`ix_faq_items_event_state_sort`）。

### 48.3.10 Announcement list (`API-ADM-CNT-009`, `announcementListQuery`)

```ts
z.object({
  state: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
  ...pageQuery,
}).strict();
```

Sort: `published_at DESC, public_ref DESC`（`app.announcements.published_at`、`ix_announcements_event_state_published`）。`SPEC-110 §12`のAnnouncement canonical sortを維持する。`published_at` がNULLの行（一度も公開していない `DRAFT`・`ARCHIVED`）は先頭（`NULLS FIRST`）に置き、cursorは `published_at` のNULLの有無を含めて結び付ける（§46.1 の9、`UCR-110-027`）。

### 48.3.11 Entry Ticket Offering list (`API-ADM-ENT-SALES-001`, `entryOfferingListQuery`)

```ts
z.object({
  sale_control_state: z.enum(["ENABLED", "SUSPENDED"]).optional(),
  ...pageQuery,
}).strict();
```

Sort: `created_at DESC, public_ref DESC`（`app.entry_ticket_offerings.created_at`）。

### 48.3.12 Karaoke Sales Configuration list (`API-ADM-KRK-SALES-001`, `karaokeSalesConfigListQuery`)

```ts
z.object({
  sale_control_state: z.enum(["ENABLED", "SUSPENDED"]).optional(),
  ...pageQuery,
}).strict();
```

Sort: `created_at DESC, public_ref DESC`（`app.karaoke_sales_configurations.created_at`）。

Notification Admin listは`SPEC-120 §36`のquery allowlistを使用する。

### 48.3.13 Sponsor Logo list (`API-ADM-CNT-017`, `sponsorLogoListQuery`)

```ts
z.object({
  state: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
  ...pageQuery,
}).strict();
```

Sort: `sort_order ASC, public_ref ASC`。cursorはこのtupleとstate filterを結び付け、filter変更時は破棄する。

## 48.4 Goods Handoff manage

### API-ADM-HOF-001 — Admin Goods Handoff list

- `GET /api/v1/admin/goods-handoffs`
- **Auth:** verified Identity + active `ADMINISTRATOR`; **Capability:** `goods_handoff.manage`
- **Query:** §48.3 `goodsHandoffListQuery`
- **Response 200:** list envelope。各itemは`handoff_ref`（uuid, non-null）, `goods_item_ref`（uuid, non-null）, `goods_name`（text, non-null）, `quantity`（integer > 0, non-null）, `handoff_state`（`PENDING|COMPLETED|VOID`, non-null）, `goods_order_item_state`（`PENDING_PAYMENT|FULFILLABLE|CANCELED`, non-null）, `order_ref`（uuid, non-null; `app.orders.public_ref`）, `customer_profile_ref`（uuid, non-null; `app.business_profiles.public_ref`）, `created_at`（timestamp, non-null）, `completed_at`（timestamp, nullable）, `completion_actor`（nullable; `null` or `{ "profile_ref": uuid, "role": "STAFF"|"ADMINISTRATOR" }`）。`completion_actor`はpresent時のみ`completed_by_profile_id` / `completed_role_assignment_id`から導出する。raw Email、Internal ID、Auth Subject、raw QR token、unrelated Customer historyを返さない。
- **Sort:** `created_at DESC, public_ref DESC`。
- **Trace:** `FR-ADM-017`, `PG-ADM-015`, `SPEC-130 §30.1`, `ADM-GDS-014,016`.

### API-ADM-HOF-002 — Admin Goods Handoff detail

- `GET /api/v1/admin/goods-handoffs/{handoff_ref}`
- **Auth:** active `ADMINISTRATOR`; **Capability:** `goods_handoff.manage`
- **Response 200:** `handoff_ref`（uuid, non-null）, `handoff_state`（`PENDING|COMPLETED|VOID`, non-null）, `created_at`（timestamp, non-null）, `completed_at`（timestamp, nullable）, `goods_item_ref`（uuid, non-null）, `goods_order_item_state`（`PENDING_PAYMENT|FULFILLABLE|CANCELED`, non-null）, `goods_name`（text, non-null）, `quantity`（integer > 0, non-null）, `order_ref`（uuid, non-null）, `customer_profile_ref`（uuid, non-null）, `completion_actor`（nullable; `null` or `{ "profile_ref": uuid, "role": "STAFF"|"ADMINISTRATOR" }`）, `command_available`（boolean, non-null; server current preconditionの候補表示のみ）。
- **No response:** 任意State編集用のfield、raw Email、Internal ID、Auth Subject、raw QR token、unrelated history。
- **404:** unknown ref。
- **Trace:** `FR-ADM-017`, `PG-ADM-016`, `SPEC-130 §30.2`, `ADM-GDS-014,016`.

### API-ADM-HOF-003 — Administrative Handoff Completion

- **Method:** `POST`
- **Path:** `/api/v1/admin/goods-handoffs/{handoff_ref}/complete`
- **Auth:** verified Identity + active `ADMINISTRATOR`
- **Capability:** `goods_handoff.manage`（`goods_handoff.execute` ではない。`AR-ROLE-013,015` / `ADM-GDS-005`）
- **Idempotency-Key:** required
- **Body:** `{}`。Handoff State値、任意target state、`PENDING|COMPLETED|VOID` inputを受け取らない。
- **Precondition:** server current Handoff `PENDING` かつ Goods Order Item `FULFILLABLE`（`BR-GDS-010`）。unresolved inconsistencyでcurrent authorityを安全に確定できない場合は成立させない。
- **DB:** Goods Order Item → Handoff `FOR UPDATE`; conditional `PENDING -> COMPLETED`; `completed_by_profile_id` / active `ADMINISTRATOR` role assignment / `completed_at`を完了記録として設定; 1:1 Handoff uniqueをfallbackとする。
- **Effects:** 対象Handoffを一度だけ`PENDING -> COMPLETED`。completion actor / timeを追跡可能にする。既存Order / Payment / Customer ownership / sales configuration / Inventory counterを本commandだけで変更しない。`COMPLETED`はTerminal。
- **Replay:** already `COMPLETED`は新規completionを成立させず、200 existing completion summaryを返す（`ADM-GDS-008,013`）。
- **Conflicts:** Handoff `VOID`またはItem non-fulfillableは`409 STATE_CONFLICT`。stale / conflict時はcurrent detailをreloadし、Clientは自動再送しない。
- **Forbidden:** direct `PENDING -> VOID`、`COMPLETED -> PENDING|VOID`、undo / reopen / reset、generic state editor、Staff通常completionの権限借用（`ADM-GDS-006,009〜011`）。
- **Response 200:** `handoff_ref`（uuid, non-null）, `handoff_state`（`COMPLETED`, non-null）, `goods_order_item_state`（non-null）, `completed_at`（timestamp, non-null）, `completion_actor`（`{ "profile_ref": uuid, "role": "STAFF"|"ADMINISTRATOR" }`, non-null）。raw Email、Internal ID、Auth Subjectを返さない。
- **Audit:** handoff ref, goods item ref, before / after state, result（`OPS-AUD-*`）。
- **Trace:** `FR-ADM-017,020`, `BR-GDS-010〜013`, `AR-ROLE-013,015`, `AR-AZ-015`, `SPEC-130 §30.4`, `ADM-GDS-005〜016`.

## 48.5 Administrator recovery commands

`recovery.exception.execute`は本節に列挙したoperation-specific commandまたは上流で明示済みのRecoveryだけに使用し、generic state mutation / arbitrary SQL / constraint disableを提供しない（`AR-ROLE-014`, `REL-ADM-001`）。全commandは`recovery.review`でcurrent stateを参照したうえで実行し、Requestごとにcurrent Role / Capabilityを再評価する。共通条件:

- `Idempotency-Key` required。same Business Cause / Provider keyを維持し、new key / new target / 反対state mutationを自動送信しない。
- current authorityをserver-sideで取得し、Case / browser snapshotをpreconditionにしない。
- external provider call中にDB transactionをopenしない。Admin manual recovery HTTP requestは15秒以内にfinal resultを返し、確定不能ならpending / unknownを返して同期waitしない。
- result unknownをsuccessへ変換しない。raw provider body / Secret / raw QR / full Emailをresponse / logへ返さない。
- 15秒 / deadline超過または未知のauthorityは`409 CONSISTENCY_REVIEW_REQUIRED`または`503 TEMPORARY_UNAVAILABLE`。
- Audit Eventはconcrete Operation IDを保持する（`OBS-AUD-011`）。

SPEC-150 Manual Recovery Runbookとの対応:

| SPEC-150 Runbook | Canonical operation |
|---|---|
| §46 Stripe Checkout Unknown | `API-ADM-REC-003` |
| §47 Payment Confirmation Mismatch | `API-ADM-REC-004` |
| §48 Refund Unknown | `API-ADM-REC-005` |
| §49 QR Token Compromise / Rotation | `API-ADM-TQR-001`（既存） |
| §51 Karaoke Reservation Cancellation | `API-ADM-KRK-007`（既存） |
| §52 Notification Failed / Blocked | `API-ADM-EML-004/005`（SPEC-120） |
| §53 Notification Unknown Result | `API-ADM-REC-006` |
| §55 Consistency Review Recovery | `API-ADM-REC-007` およびCase reasonに対応するoperation-specific recovery |
| §56 Goods Inventory Adjustment / Counter Recovery | `API-ADM-GDS-005` |
| §57 Last Administrator Emergency Recovery | `SPEC-150 §20` / `SPEC-180`（通常Role Assignment APIの外） |

### API-ADM-REC-003 — Reconcile unknown Checkout Attempt

- **Method:** `POST`
- **Path:** `/api/v1/admin/recovery/checkout-attempts/{checkout_attempt_ref}/reconcile`
- **Auth:** active `ADMINISTRATOR`; **Capability:** `recovery.exception.execute`
- **Body:** `{}`
- **Precondition:** Checkout Attempt `creation_result=UNKNOWN` unresolved、Order `PREPARED|REVIEW_REQUIRED`、same `(Order, Checkout Attempt)` / Stripe idempotency keyを特定済み。
- **Locks:** Order → Checkout Attempt → Allocation / Hold / Slot（`SPEC-100` lock order）。
- **Allowed:** existing SessionをBindingして上流preconditionが成立する場合だけOrderを`AWAITING_PAYMENT`へ進める、またはProvider非作成が明確な場合だけAttemptを`FAILED`へ確定する。Stripe照合はDB transaction外。
- **Forbidden:** unknownのままnew key / new Session / Hold再生成 / Order再作成。Case snapshot依存の状態変更。
- **Success:** exactly 1 active CheckoutまたはProvider非作成が明確な状態。
- **Unknown:** mutationなし、Case unresolved維持。successを返さない。
- **Response 200:** Checkout Attempt / Order current safe state summary（`checkout_attempt_ref`, `order_ref`, `creation_result`, Order state, active / reused flag）。new Session URL / provider bodyは返さない。
- **Post verification:** active Binding <= 1、amount / currency一致、Karaoke時間条件一致。
- **Trace:** `REL-REC-010〜013`, `PAY-CHK-*`, `SPEC-150 §46`.

### API-ADM-REC-004 — Reconcile Payment Confirmation mismatch

- **Method:** `POST`
- **Path:** `/api/v1/admin/recovery/orders/{order_ref}/reconcile-payment-confirmation`
- **Auth:** active `ADMINISTRATOR`; **Capability:** `recovery.exception.execute`
- **Body:** `{}`
- **Precondition:** verified Stripe current paid authorityとBusiness Confirmation未成立、またはOrder `REVIEW_REQUIRED`。same Business Cause / Payment Binding。Stripe current authorityは、DB transactionの前にserver-to-serverで取得したCheckout Sessionとする。Stripe上で支払済み（Sessionが `complete`・`paid`）で確定へ進む分岐では、そのPaymentIntentと `latest_charge` のChargeも取得し、確定のtransactionへその値を渡す（`SPEC-070` `PAY-CFM-015`。PaymentIntent・Chargeが得られない、または `succeeded` でなければ確定へ進まない）。未支払が確定した場合の分岐（**Allowed** の終端への遷移）は、従来どおり未支払を示すStripeの結果（Sessionの状態等）で判定し、PaymentIntent・Chargeの取得や `succeeded` を前提にしない。
- **Transaction / Locks:** `API-WHK-001 §32.1` のPurpose別Business Confirmation transactionをそのまま再利用する。Entry: Order → Allocation → Offering; Karaoke: Order → Hold → Slot; Goods: Order → Allocation → Inventory → Goods Order Item（`SPEC-100 §48` Payment Confirmation行）。本operation専用の別lock順序を定義せず、同じEntitlement・同じtransactionで確定する。
- **Allowed:** 上流`REVIEW_REQUIRED -> CONFIRMED`を同じBusiness Confirmation transaction（`API-WHK-001 §32.1`）で成立させる、または未支払が確定した場合だけ上流許可terminalへ進める。
- **Forbidden:** terminal `CANCELED|EXPIRED|PAYMENT_FAILED -> CONFIRMED`、missing entitlementをtransaction外で個別生成、resource奪回。amount / currency / environment不一致のまま確定しない。
- **Idempotency:** existing Order / payment binding / entitlement uniques。
- **Unknown:** mutationなし、Case unresolved維持。
- **Review:** 確定のtransactionの前提（`SPEC-150` `REL-PAY-017`）が成り立たない場合は、確定せず、同じtransactionでOrderを `AWAITING_PAYMENT` なら `REVIEW_REQUIRED` にし（`REVIEW_REQUIRED` なら変えない）、Caseを `SPEC-150` `REL-REC-021` で記録（既存Caseへの収束を含む）してcommitしてから `409 CONSISTENCY_REVIEW_REQUIRED`（`details: null`。§49）を返す。errorを返すことを理由にrollbackしない。Transport Idempotencyの記録（§18.1）は、成功の場合と同じく `API-IDM-004`（`SPEC-100` `DB-IDM-002` の位置。業務rowのlockより前）でINSERTし、OrderとCaseと同じcommitで確定する（結果の参照はOrderの `public_ref`）。同じkeyの再送はreplayとして現在の状態で評価し直し、前提がなお成り立たなければ同じCaseへ収束して同じ `409`、成り立てば確定する（`UCR-150-011`）。Payment Bindingの更新が一意制約（`23505`）に当たった場合は、Caseを作らず全体をrollbackして `500 INTERNAL_ERROR` とする（`SPEC-150` `REL-PAY-017`）。rollbackするのは確定のtransaction全体（Order・Allocation・counter・権利・Payment Binding・Case・Transport Idempotencyの記録と、同じtransactionで書いたAudit）である。`SPEC-160` §37 `OBS-AUD-012` のimportant failureのAuditは、rollbackしたtransactionには残らないため、既存の規則（`SPEC-160` §37。操作者と対象を安全に特定できる場合）に従って記録する。
- **Response 200:** Order current state、state transition result、entitlement summary safe refs。provider raw bodyを返さない。
- **Post verification:** `INV-010-02,03,04,07,10`。
- **Trace:** `PAY-CFM-*`, `SPEC-150 §47`, `REL-PAY-017`, `REL-REC-021`, `DB-PAY-008`.

### API-ADM-REC-005 — Reconcile Refund result

- **Method:** `POST`
- **Path:** `/api/v1/admin/recovery/orders/{order_ref}/refund-result-reconcile`
- **Auth:** active `ADMINISTRATOR`; **Capability:** `recovery.exception.execute`
- **Body:** `{}`
- **Precondition:** current live full Refund Recordが`REQUESTED|PENDING|REVIEW_REQUIRED`、same Refund Business Cause / Stripe idempotency key / `stripe_refund_id`を特定済み。
- **Locks:** Refund Record → Order。Domain cancellationを伴う場合は対象Domain lock order。
- **Allowed:** existing Refund Recordへverified Stripe current resultをcorrelateし、`PENDING|SUCCEEDED|FAILED`へ上流許可transition。Financial Refund resultとDomain cancellation resultを分離する（`DB-PAY-007`）。
- **Forbidden:** 2件目Refund、別keyでfull refund、amount推測、financial success rollback。
- **Idempotency:** existing Refund Record / Stripe key。Refund `SUCCEEDED` replayは200 existing result。
- **Unknown:** no write retry、Case unresolved維持。
- **Response 200:** Refund Record public operational summary（refund state, amount, currency, provider result category）。raw provider body / Secretを返さない。
- **Post verification:** no duplicate live full Refund、amount / currency一致。
- **Trace:** `PAY-RFD-*`, `DB-PAY-006,007`, `SPEC-150 §48`.

### API-ADM-REC-006 — Reconcile Notification unknown provider result

- **Method:** `POST`
- **Path:** `/api/v1/admin/recovery/notifications/{notification_ref}/reconcile`
- **Auth:** active `ADMINISTRATOR`; **Capability:** `recovery.exception.execute`
- **Body:** `{}`
- **Precondition:** Delivery Jobが次のいずれかであり、same AttemptのProvider Correlation Key / `business_cause_key`、verified webhook receiptで結果を相関できる。(a) `UNKNOWN_RESULT`。(b) `BLOCKED` で、result `UNKNOWN` のAttemptが残る（`SPEC-120` §25.1 の22時間の期限、または §25.2 のBusiness DB restoreで `BLOCKED` になったJob）。(b) は本operationをAdministratorが明示的に実行したときだけ照合し、自動では適用しない（`SPEC-120` §28.3。G-d6の変更、利用者の決定、2026-12-23）。Consistency Review Caseの有無・内容はpreconditionにしない。ZeptoMailのProvider Result Lookup（Email Logs API）は使わない（`SPEC-120` §28.3、G-d10。利用者の決定、2026-12-21）。
- **Provider lookup:** ZeptoMailを照会せず、受信済みのverified webhook receiptだけで判定する（`SPEC-120` §28.3）。Send Mail APIは呼ばない（`SPEC-120` `EML-IDM-002`）。一致するreceiptがないことはdefinitive non-acceptanceではない。
- **Locks / revalidation:** lookup後に`SPEC-120 §30.1`のcanonical local lock order `email_delivery_jobs -> notification_requests -> email_delivery_attempts`でcurrent stateを再取得・再検証してからconditional persistenceする。Case / browser snapshotをpreconditionにしない。
- **Allowed:** same provider resultをlocal persistenceへ反映し、`SENT` / `CLOSED`へ、またはdefinitive non-acceptanceが安全に確認され上流が許す場合だけretryable pathへ戻す。(b) の `BLOCKED` のJobは、Provider Acceptanceを確立できた場合の `SENT` / `CLOSED` だけとし、retryable pathへは戻さない。
- **Forbidden:** 新Provider Correlation Key、Send Mail APIの呼出し、recipient変更、blind resend、`SENT` overwrite、元Business Transaction再実行。
- **Idempotency:** same AttemptのProvider Correlation Key。Source Order / Reservation stateを変更しない。
- **Errors:** `SPEC-120 §37`のNotification error codeを使用。`409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN`等でblind mutationを拒否する。(b) でAcceptanceを確立できなければ `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` とし、Jobは `BLOCKED` のまま変えない。
- **Case:** 本operationはConsistency Review Caseを変えない。`EML_PROVIDER_RESULT_UNRESOLVED` Caseは、本operationの成功後に `API-ADM-REC-007` のpost-verificationでresolveする（`SPEC-150` §53）。
- **Response 200:** Notification Domain / Processing State safe summary（`notification_ref`, `state`, `processing_state`, safe provider correlation）。Email本文 / provider body / recipient全文を返さない。
- **Trace:** `EML-*`, `SPEC-150 §53`.

### API-ADM-REC-007 — Post-verification resolve Consistency Review case

- **Method:** `POST`
- **Path:** `/api/v1/admin/recovery/consistency-reviews/{case_ref}/resolve`
- **Auth:** active `ADMINISTRATOR`; **Capability:** `recovery.exception.execute`
- **Body:** `{}`。target state / source state値、任意free-text noteを受け取らない。`app.consistency_review_cases.resolution_note` は本operationでは設定せず`NULL`のままとする。
- **Precondition:** Case unresolved。source Entityを同じlock orderで再取得し、Case作成時snapshotではなくcurrent stateをpreconditionにする（`REL-REC-010`）。Caseがstaleでcurrent stateが既に正規状態へ収束済み、または対応するoperation-specific recoveryが完了し、Authority + Domain Invariantの再検証が成立する場合だけ。reason `AUTH_PROFILE_RELATION_INCONSISTENT` の収束条件は `SPEC-150` `REL-REC-017` とする。
- **Allowed:** post-verification後に`resolved_at`を設定する。source historyを削除しない。Case reasonに対応する上流専用Recoveryを代替しない。
- **Forbidden:** mark-fixed only、generic state write、arbitrary SQL、constraint disable、browserだけでresolvedにする操作。
- **Idempotency:** already resolved replayは200 existing result。同じincidentのretryで新Caseを増やさない。
- **Errors:** 再検証不成立は`409 CONSISTENCY_REVIEW_REQUIRED`。
- **Response 200:** `case_ref`, `resolved_at`。Internal IDs / source history / free-text noteを返さない。
- **Trace:** `REL-REC-010〜013`, `REL-REC-017`, `DB-XFN-002,003`, `SPEC-150 §55`.

---

# Part XIII — Consistency Review / Recovery Read

## 49. Consistency Review representation

Order `REVIEW_REQUIRED`はOrder resource state。Cross-entity unresolved issueは`app.consistency_review_cases`で追跡する。

Client向け一般Order status:

```json
{
  "state": "REVIEW_REQUIRED",
  "outcome": "REVIEW_REQUIRED",
  "support_reference": null
}
```

一般Userへ内部reason code / provider identifiersを返さない。

Administrator `recovery.review` responseは`case_ref`, opened_at, allowlisted reason category, related public refsを返せるが、Internal IDsは返さない。Caseの `auth_subject` と `dedupe_key` はAdministratorの応答にも返さない（`SEC-PII-002`、`SPEC-100` `DB-XFN-004`）。`AUTH_PROFILE_RELATION_INCONSISTENT` のCaseはrelated public refsを持たない。

Consistency Review readは §48.3 `consistencyReviewListQuery` を使用し、defaultは`resolution=UNRESOLVED`（`resolved_at IS NULL`相当）とする。Post-verification resolutionは §48.5 `API-ADM-REC-007` だけが提供し、mark-fixed only / generic state writeを提供しない。

**API-REC-001:** `recovery.exception.execute` は「任意SQL」「任意state変更」「constraint無効化」を提供しない。各Recovery endpointを明示的なOperation ID / precondition / transactionとして実装する。

---

# Part XIV — Database Failure / Retry Boundary

## 50. SQLSTATE mapping

- `40001`, `40P01`, `55P03`（lock timeout）: transaction-level retryable。SPEC-150の回数 / backoff内で同Business Causeをretry。exhausted -> `503 DATABASE_TEMPORARY_FAILURE`。
- `57014`（`query_canceled`。statement timeoutとcancel requestを区別しない）: Honoは自動retryしない（`SPEC-150` `REL-DB-001`・`REL-DB-010`）。読取りのOperationか、transactionの中かを問わず、次のとおり扱う。
  - **`COMMIT` より前の文:** 明示的なtransactionの中で `COMMIT` より前の文が `57014` で失敗した場合、当該transactionはcommitされない。明示的に `ROLLBACK` し、Order・Allocation・counter・replay記録（§18.1）など当該transactionの書込みは残らない。書込みを含まない読取りの文（transactionを使わない単独の読取りを含む）も、この場合と同じに扱う。
  - **`COMMIT`:** `COMMIT`、または書込みを含み暗黙のtransaction（`BEGIN` なしの単独の文）でcommitされる文が `57014` を返した場合、commitの成否は不明である。PostgreSQLは、commitの完了後に保留中のcancelを処理して `57014` を返すことがある。§51 のcommitの成否が不明な場合（`SPEC-150` `REL-DB-006` の `UNKNOWN_RESULT`）とし、commit済みとも未commitとも断定しない。
  - **応答:** どちらの場合も、Operationを完了できない（必須のデータを取得できない、業務更新が成立したと確認できない）なら `503 DATABASE_TEMPORARY_FAILURE`（retryable）とし、空の一覧、`404`、在庫0、不成立、`500` に変換しない。ただし、Operationが部分障害の応答を定める場合（§31 `API-ORD-003` の `notification_summary: null`）と、Provider向けの結果の表を持つWebhook route（§32.2。`FAILED_RETRYABLE` は `500`、Receiptを保存できない場合は `SPEC-150` `REL-WHK-003` の `503 DATABASE_TEMPORARY_FAILURE`（§32））は、その定めに従う。同じOperationで先にcommitしたtransactionの結果は §18.1・§52 のとおり扱う。
  - **Clientの再試行:** 他の `503 DATABASE_TEMPORARY_FAILURE` と同じく `SPEC-150` §13 に従い、`57014` だけの再送規則を設けない。
- `23505`: constraint名を分類。Known idempotent duplicateはexisting resultへ収束、known capacity/active unique loserは409、unknownは500/review。
- `23514`:通常はimplementation/domain invariant mismatch。Client validation errorへ安易に変換しない。
- `23503`: stale reference / implementation raceを安全に分類できる場合のみ404/409。それ以外500。
- `23P01`: Karaoke overlap known conflictは409 `SLOT_UNAVAILABLE` / `SLOT_GENERATION_OVERLAP`; blind retry禁止。

## 51. Database unavailable

Connection failure / timeout等でtransaction commitの成否が不明な場合:

- partial successを返さない。
- new Business Causeを作らない。
- response `503 DATABASE_TEMPORARY_FAILURE`。
- Client retry時は、記録（§18.1）を作るOperation（`API-IDM-003` の対象）ではsame Idempotency-Key + Domain Business Cause lookupで既存commit有無を再判定する。記録は業務更新と同じtransactionなので、commitの成否が不明でも「記録だけがある」状態は生じない。記録を作らないOperationは、§52 のDomain idempotency（各Operationの既存の照合契約）で再判定し、存在しない記録を前提にしない。Check-inはTicket `USED` とexactly one Check-inを再取得して `ALREADY_USED` へ収束する（§39、`SPEC-150` `REL-RTY-013`・`REL-TQR-009`）。
- Entry Check-inは、503を返す前に、新しい接続による照合を1回行う（`SPEC-080` `TQR-OUT-008`）。Ticketが `USED` で、対応Check-inが自分の作成した行だけなら `CHECKED_IN`、別の要求の作成した1件だけなら `ALREADY_USED` を返す。それ以外（照合できない場合を含む）は503とし、次のscanが上の規則で収束する。

`COMMIT` より前の文の `57014` は、serverが応答したerrorでありcommitされていないので、本節に当たらない（応答は同じ `503 DATABASE_TEMPORARY_FAILURE`。分類は §50）。`COMMIT` への `57014` は、本節のcommitの成否が不明な場合に当たる（§50）。

DB outageを「sold out」「unknown token」「empty list」に変換しない。

---

# Part XV — Idempotency Matrix

## 52. Domain idempotency

| Business Cause | Canonical key / primitive | API behavior |
|---|---|---|
| Purchase start | transport key + normalized request, but Domain allocation/order relation authoritative | replay existing Order |
| Checkout Attempt | `(Order, Checkout Attempt)` + Stripe idempotency key | same Session result recovery |
| Webhook | Stripe Event ID unique | processed/ignored replay |
| Payment Confirmation | Order / payment binding + state + entitlement uniques | no double confirmation |
| Entry Ticket issuance | `(Order Item, issuance ordinal)` unique | existing Ticket reuse |
| Entry QR initial provisioning | `(Ticket, initial-active-token)` + `ux_qr_tokens_entry_active` | existing Active Token reuse |
| Slot generation | batch cause + deterministic candidate; exact unique | exact existing reuse |
| Karaoke Hold | Slot active partial unique + Order relation | one active winner |
| Reservation | Order Item / Slot / Hold unique | existing Reservation reuse |
| Karaoke Ticket | Reservation unique | existing Ticket reuse |
| Check-in | Ticket single-use + Check-in ticket unique | `ALREADY_USED` |
| Goods Allocation commit | allocation conditional state | no double inventory commit |
| Goods Handoff completion（Staff / Administrator） | 1:1 Handoff + conditional `PENDING -> COMPLETED` | existing completion reuse、second completionなし |
| Entry Ticket Offering update | transport key + Offering current row / counter precondition | replay existing configuration state |
| Karaoke Sales Configuration update | transport key + Configuration current row precondition | replay existing configuration state |
| Goods sales / public field update / Inventory adjustment | transport key + current counter precondition + CHECK | no double adjustment |
| Public content command | transport key + current Publication State conditional update | existing command result reuse |
| Role Assignment mutation | transport key + active partial unique / advisory lock | existing assignment reuse |
| Refund | Refund Record + Stripe idempotency + live full partial unique | same refund recovery |
| Refund result reconcile | existing Refund Record + Stripe key | exactly 1 financial outcome |
| Checkout Attempt reconcile | same `(Order, Checkout Attempt)` + Stripe idempotency key | same Session / Attempt result |
| Payment Confirmation reconcile | Order / payment binding + state + entitlement uniques | no double confirmation |
| Notification unknown result reconcile | same Attempt / provider key + `business_cause_key` | same provider result、new provider keyなし |
| Consistency Review resolve | `case_ref` + `resolved_at` conditional + `dedupe_key` | existing resolved result reuse |
| Notification Request | `business_cause_key UNIQUE` | SPEC-120 reuses same request |

**API-IDM-002:** Client Request ID / Idempotency-Keyだけを唯一のDomain idempotency keyにしない。

上表の「transport key」は §18.1 のreplay記録の判定（`API-IDM-005`〜`API-IDM-006`）を指す。記録は補助であり、表の「Canonical key / primitive」のうちDomainの関係・UNIQUEが本命である。

---

# Part XVI — Security Boundary

## 53. API input trust

次をClient authorityとして使用禁止。

- user ID / auth subject
- profile ID / owner
- role / permission / Customer flag
- price / currency / subtotal / total
- inventory / capacity / availability
- payment success / refund success
- Order state / Ticket state / Reservation state
- QR token lifecycle

## 54. Mass assignment

PATCH/POSTはoperationごとにZod objectを`strict()`相当で定義し、未知fieldを拒否する。DB row objectをそのままrequest bodyへspreadしない。

## 55. Response minimization

- Public: PUBLISHED / sellable decisionに必要な範囲。
- Self:本人所有resourceだけ。
- Staff:受付 / Handoff判断に必要な最小summary。
- Admin:operationに必要な業務情報。Secretsなし。

Public ReferenceはAuthorizationではない。

## 56. QR / Stripe secret logging

禁止:

- raw QR payload / token
- encrypted QR material
- token lookup digest
- Authorization Bearer token
- Stripe webhook signature secret
- Stripe Secret Key
- complete Checkout URLの不用意なstructured log

Request ID、Operation ID、Public Reference、safe provider object IDの限定使用はSPEC-160へ委譲する。

## 56.1 Rate limit class assignment

各canonical `API-*` Operation IDは、`SPEC-140` §68のClass IDのうちexactly 1つに属する。上限値、key、追加ruleは `SPEC-140` §68が定義し、本節はどのOperationがどのclassかだけを定義する。

| Class ID | Operation ID / route |
|---|---|
| `public_read` | `API-PUB-001`〜`API-PUB-012` |
| `stripe_webhook` | `API-WHK-001` |
| `resend_webhook` | `API-WHK-EML-001` |
| `auth_session` | §23.1の許可表で `auth_session` のroute: `GET /auth/get-session`、`GET /auth/token`、`POST /auth/sign-out`（Operation IDを持たないroute） |
| `auth_callback` | §23.1の許可表で `auth_callback` のroute: `GET /auth/verify-email`、`GET /auth/magic-link/verify`（メールのリンクから開かれる認証完了のGET。Operation IDを持たないroute） |
| `auth_form_proxy` | §23.1の許可表で `auth_form_proxy` のroute: `POST /auth/sign-up/email`、`/auth/sign-in/email`、`/auth/sign-in/social`、`/auth/sign-in/email-otp`、`/auth/sign-in/magic-link`、`/auth/send-verification-email`、`/auth/request-password-reset`、`/auth/reset-password`、`/auth/email-otp/send-verification-otp`、`/auth/email-otp/verify-email`（Operation IDを持たないroute） |
| `self_read` | `API-AUTH-001`, `API-AUTH-002`, `API-PUR-ELG-001`, `API-ORD-001`, `API-ORD-003`, `API-TKT-001`, `API-TKT-002`, `API-KRK-SELF-001`, `API-KRK-SELF-002`, `API-GDS-SELF-001`, `API-GDS-SELF-002` |
| `self_read`（Administrator read） | §41のAdministrator read catalogの全Operation、および `API-ADM-EML-001`, `API-ADM-EML-002`, `API-ADM-EML-003`（`SPEC-120`） |
| `self_read`（Staff read） | `API-STF-GDS-002`（Goods Handoffの対象確認。read-onlyで、完了用の `goods_handoff` のGoods Item枠を消費しない） |
| `purchase_checkout` | `API-PUR-CART-001`, `API-PUR-ENTRY-001`, `API-PUR-KRK-001`, `API-PUR-GDS-001`, `API-CHK-001`, `API-ORD-002` |
| `qr_display` | `API-TKT-003`, `API-KRK-SELF-003` |
| `profile_mutation` | `API-AUTH-003`, `API-AUTH-004` |
| `staff_checkin` | `API-STF-CHK-001`, `API-STF-CHK-002` |
| `goods_handoff` | `API-STF-GDS-001` |
| `admin_mutation` | `API-ADM-CNT-002`, `API-ADM-CNT-005`〜`API-ADM-CNT-008`, `API-ADM-CNT-011`〜`API-ADM-CNT-016`, `API-ADM-CNT-019`〜`API-ADM-CNT-021`, `API-ADM-KRK-003`〜`API-ADM-KRK-007`, `API-ADM-ENT-SALES-003`, `API-ADM-KRK-SALES-003`, `API-ADM-GDS-004`, `API-ADM-GDS-005`, `API-ADM-HOF-003` |
| `role_assignment` | `API-ADM-ROL-002`, `API-ADM-ROL-003` |
| `high_risk_recovery` | `API-ADM-PAY-001`, `API-ADM-TQR-001`, `API-ADM-EML-004`, `API-ADM-EML-005`, `API-ADM-REC-003`〜`API-ADM-REC-007` |

`auth_failure_guard_attendee` と `auth_failure_guard_operator` はOperationのclassではなく、上記classに付随するguardである（`SPEC-140` §68.1）。

**API-RLC-001:** 本節に載っていないcanonical Operation IDをrouteとして登録しない。classを持たないOperationは、route registryの検証（startupおよびtest）で検出し、serviceをReadyにしない。「classがないので無制限」としない。

**API-RLC-002:** `API-ADM-READ-001` の「1 route = 1 Operation ID」に合わせ、1つのOperation IDが複数classに属さない。新しいOperation IDを追加する変更は、本節へのclass割当を同一変更に含める。

**API-RLC-004:** `/auth/*` proxyの許可routeは、§23.1の許可表（15経路。method、path、Class）を唯一の正とする。実装の許可リストは、この表と**完全に一致**しなければならない。表にない経路を実装が公開する、または表の経路が実装にない、あるいはClassが異なる場合は、startupおよびtestで検出し、serviceをReadyにしない。Operation IDを持たない経路を、実装側だけで追加して `auth_form_proxy` として通してはならない。

**API-RLC-005:** read-onlyのOperationを、同じ対象のmutationとresource counterを共有するclassに割り当てない。参照のGETが、同じ対象への正規のmutationの枠を消費してはならないためである（例: `API-STF-GDS-002` は `self_read`、`API-STF-GDS-001` は `goods_handoff`）。新しいread-only Operationを追加する変更は、そのOperationが属するclassにresource counterがある場合、同じ対象のmutationとcounterを共有しないことを確認する。

**API-RLC-006:** `purchase_checkout` の段階3のresource（`SPEC-140` `SEC-ABU-029`）は次のとおりとする。`API-PUR-CART-001` はbodyの全Itemのdistinctな参照（ENTRYは `offering_ref`、GOODSは `goods_ref`）、`API-PUR-ENTRY-001` は `offering_ref`、`API-PUR-GDS-001` は `goods_ref`、`API-PUR-KRK-001` は `slot_ref`、`API-CHK-001` と `API-ORD-002` は `order_ref`。段階3の評価は、1回のatomic評価として行う。購入開始の4 operation（CART / ENTRY / GDS / KRK）は、`purchase.start` の確認（§28。owner relationを持たない）に成功し、全対象の購入可否の事前確認（`SPEC-140` `SEC-ABU-029`）が購入可能と判定した場合だけ評価する。`API-CHK-001` と `API-ORD-002` は、owner-safeなOrder取得（手順6）の後に評価する。この取得が存在確認を兼ねるため、存在しない・他人の `order_ref` は取得で `404` となり、段階3のcounterに到達しない（段階3は存在確認の前ではなく、存在確認を兼ねる取得の後である）。UUID形式の参照は、検証後にlowercase canonical形式へ正規化してから、重複判定とHMAC導出を行う（`SPEC-140` `SEC-ABU-015`）。

**API-RLC-007:** §56.1 のうち、`SPEC-140` §68 の「Additional」列にresource ruleを持つclass（`qr_display`、`staff_checkin`、`goods_handoff`、`admin_mutation`、`role_assignment`、`high_risk_recovery`。`purchase_checkout` は `API-RLC-006`）の全Operationについて、段階3のresource参照を次の表で定める。表は各Operationの定義（path、body）を読んで作成した**設計判断**であり、Operationを追加・変更しない。resource counterのkeyは「class、参照の種類、lowercase canonical形式の参照」から導出し（`SPEC-140` `SEC-ABU-015`）、Operation IDを含めない。同じclassで同じ参照の種類を持つOperation（例: `high_risk_recovery` の `order_ref`）は、同じ対象への操作として枠を共有する。classが異なれば同じ参照でも共有しない（`admin_mutation` の `reservation_ref` と `qr_display` の `reservation_ref` は別のcounter）。

| class | Operation ID | 段階3のresource参照 | 備考 |
|---|---|---|---|
| `qr_display` | `API-TKT-003` | `ticket_ref`（path） | owner-safeなTicket取得（手順6）の後。per Ticketの枠 |
| `qr_display` | `API-KRK-SELF-003` | `reservation_ref`（path） | owner-safeなReservation + Ticket取得の後。pathに `ticket_ref` がなく、Ticketを得るには取得が必要なため、Reservationをkeyとする。このOperationはReservationに対応する1件のKaraoke Ticketを対象とする（`API-KRK-SELF-003`）ため、`SPEC-140` §68 の「per Ticket」と同じ範囲を、`reservation_ref` で評価する |
| `staff_checkin` | `API-STF-CHK-001`、`API-STF-CHK-002` | QR digest | bodyのQR payloadの形式検証の後に導出する。Capability（`entry_checkin.execute` / `karaoke_checkin.execute`）の確認後、QR照会の前 |
| `goods_handoff` | `API-STF-GDS-001` | `goods_item_ref`（path） | Capability確認後、Goods Itemの存在確認の前 |
| `admin_mutation` | `API-ADM-CNT-002` | 固定識別子 `event` | pathにもbodyにも参照がない。Eventは1件だけなので、固定のresource識別子を使う |
| `admin_mutation` | `API-ADM-CNT-005`、`API-ADM-CNT-011`、`API-ADM-CNT-019` | なし（新規作成） | 対象が存在しない作成。resource ruleは評価せず、subject ruleだけで抑える |
| `admin_mutation` | `API-ADM-CNT-006`〜`API-ADM-CNT-008`、`API-ADM-CNT-015` | `faq_ref`（path） | |
| `admin_mutation` | `API-ADM-CNT-012`〜`API-ADM-CNT-014`、`API-ADM-CNT-016` | `announcement_ref`（path） | |
| `admin_mutation` | `API-ADM-CNT-020`、`API-ADM-CNT-021` | `logo_ref`（path） | |
| `admin_mutation` | `API-ADM-KRK-003` | なし（一括生成） | bodyの `scope refs[]` は生成の範囲であり、変更対象のresourceではない。件数の上限が `API-ADM-KRK-003` に定義されておらず、複数参照のatomic評価へ拡張しない。resource ruleは評価せず、subject ruleとDBのlock・制約（`SPEC-100`）で抑える |
| `admin_mutation` | `API-ADM-KRK-004`〜`API-ADM-KRK-006` | `slot_ref`（path） | |
| `admin_mutation` | `API-ADM-KRK-007` | `reservation_ref`（path） | |
| `admin_mutation` | `API-ADM-ENT-SALES-003` | `offering_ref`（path） | |
| `admin_mutation` | `API-ADM-KRK-SALES-003` | `sales_configuration_ref`（path） | |
| `admin_mutation` | `API-ADM-GDS-004`、`API-ADM-GDS-005` | `goods_ref`（path） | |
| `admin_mutation` | `API-ADM-HOF-003` | `handoff_ref`（path） | |
| `role_assignment` | `API-ADM-ROL-002` | `target_profile_ref`（body） | |
| `role_assignment` | `API-ADM-ROL-003` | 対象profile（pathの `role_assignment_ref` から解決） | per target profileの枠を `API-ADM-ROL-002` と共有する。Role + Capability（`role_assignment.manage`）の確認後に、assignmentの対象profileを読取り専用の照会で解決し、解決できた場合だけ段階3を評価する。assignmentが存在しなければ `404` で、段階3は記録しない（`SPEC-140` `SEC-ABU-029`） |
| `high_risk_recovery` | `API-ADM-PAY-001`、`API-ADM-REC-004`、`API-ADM-REC-005` | `order_ref`（path） | 同じOrderへのRefundと復旧は枠を共有する |
| `high_risk_recovery` | `API-ADM-TQR-001` | `ticket_ref`（path） | |
| `high_risk_recovery` | `API-ADM-EML-004`、`API-ADM-EML-005`、`API-ADM-REC-006` | `notification_ref`（path） | |
| `high_risk_recovery` | `API-ADM-REC-003` | `checkout_attempt_ref`（path） | |
| `high_risk_recovery` | `API-ADM-REC-007` | `case_ref`（path） | |

参照を持たないOperation（上表で「なし」）は、段階3のresource ruleを評価せず、段階1・段階2のrule（IP、subject）だけを評価する。新しいOperationを§56.1のresource ruleを持つclassへ追加する変更は、本表への参照の追加（参照を持たない場合はその旨）を同一変更に含める。route registryの検証（`API-RLC-001`）は、resource ruleを持つclassの全Operationが本表に載っていることも確認する。

**API-RLC-003:** `SPEC-140` §68のClass IDまたはguardの追加・削除は `SPEC-140` の変更であり、本節のclass割当の変更はその整合を保つ。Operation IDを持たない `/auth/*` proxy、未一致path、health endpoint、CORS preflightの扱いは `SPEC-140` `SEC-ABU-018` / §68に従う。

---

# Part XVII — Endpoint Traceability Matrix

## 57. Major operation traceability

| Operation | FR / Flow / Page | Auth / Domain | Payment / TQR / KRK | DB primitive |
|---|---|---|---|---|
| Public Event | `FR-PUB-*`, `UF-PUB-001`, `PG-PUB-*` | `BR-EVT-*` | - | `app.events`, `uq_events_public_ref` |
| Profile provision | `FR-AUTH-*`, `UF-AUTH-*` | `AR-ID-*` | - | `UNIQUE(auth_subject)`, ON CONFLICT |
| Entry purchase | `FR-TKT-*`, `UF-TKT-001`, `PG-TKT-001` | `BR-SAL-*`,`BR-ORD-*` | `PAY-CHK-*` | Profile→Offering locks, allocation/capacity |
| Karaoke purchase | `FR-KRK-*`, `UF-KRK-002`, `PG-KRK-003` | `BR-KRK-*` | `KRK-HLD-*`,`KRK-PAY-*` | Profile→Slot lock, active Hold unique, GiST |
| Goods purchase | `FR-GDS-*`, `UF-GDS-001`, `PG-GDS-002` | `BR-GDS-*` | `PAY-CHK-*` | Profile→Inventory lock |
| Order status | `FR-MYP-*`, `UF-XFN-*`, `PG-XFN-001` | `AR-OWN-*` | `PAY-BRW-*` | owner-safe query |
| Webhook | `FR-XFN-*` | `BR-ORD-*`,`DI-030-*` | `PAY-WHK-*`,`PAY-CFM-*` | Event ID unique + confirmation transaction |
| Entry QR | `FR-TKT-*`, `PG-MYP-007` | `AR-OWN-*` | `TQR-TOK-*`,`TQR-DSP-*` | active token partial unique |
| Karaoke QR | `FR-KRK-*`, `PG-MYP-010` | `AR-OWN-*` | `TQR-*`,`KRK-CFM-*` | Reservation/Ticket relation + active unique |
| Entry Check-in | `FR-STF-*`, `UF-CHK-001` | `AR-ROLE-*`,`BR-CHK-*` | `TQR-CHK-*`,`TQR-IDM-*` | Ticket FOR UPDATE + Check-in unique |
| Karaoke Check-in | `FR-STF-*`, `UF-CHK-002` | `AR-ROLE-*`,`BR-CHK-*` | `TQR-CHK-*`,`KRK-CHK-*` | Ticket→Reservation lock + time predicate |
| Slot generation | `FR-KRK-*`,`FR-ADM-*` | `karaoke_slots.manage` | `KRK-GEN-*` | Scope locks + exact unique + GiST |
| Slot / Exclusive Scope read | `FR-ADM-009〜010`, `PG-ADM-007〜009` | `karaoke_slots.manage` | `KRK-SCP-*`,`KRK-EDT-*` | Slot / Scope public_ref lookup, scope usage index |
| Reservation cancellation | related `FR-ADM-*` | explicit recovery auth | `KRK-CAN-*`,`TQR-CAN-*` | Ticket→Reservation lock, Slot remains SOLD |
| Goods Handoff（Staff / Administrator） | `FR-STF-*`,`FR-GDS-*`,`FR-ADM-017` | `goods_handoff.execute` / `goods_handoff.manage` | `BR-GDS-*` | Item→Handoff lock + one-to-one unique |
| Entry Ticket Offering manage | `FR-ADM-014`, `PG-ADM-006` | `entry_sales.manage` | `BR-SAL-*` | Offering FOR UPDATE + capacity CHECK |
| Karaoke Sales Configuration manage | `FR-ADM-015`, `PG-ADM-012` | `karaoke_sales.manage` | `BR-SAL-*` | Configuration FOR UPDATE |
| Admin Goods read / update / inventory adjustment | `FR-ADM-016`, `PG-ADM-013〜014` | `goods_inventory.manage` | `BR-SAL-008` | Goods / Inventory FOR UPDATE + counter CHECK |
| Admin content manage | `FR-ADM-018`, `PG-ADM-018〜020` | `public_content.manage` | `BR-EVT-*` | Publication State conditional update |
| Role Assignment read | `FR-ADM-001`, `PG-ADM-021` | `role_assignment.manage` | - | `ux_role_assignments_profile_role_active` |
| Refund | `FR-ADM-*`,`FR-XFN-*` | `PAY-AZ-*` | `PAY-RFD-*` | Refund unique + Stripe idempotency |
| Checkout Attempt reconcile | `FR-ADM-021`, `UF-XFN-003` | `recovery.exception.execute` | `PAY-CHK-*` | same `(Order, Attempt)` / Stripe key |
| Payment Confirmation reconcile | `FR-ADM-021`, `UF-XFN-003` | `recovery.exception.execute` | `PAY-CFM-*` | payment confirmation lock order + entitlement uniques |
| Refund result reconcile | `FR-ADM-021`, `UF-XFN-003` | `recovery.exception.execute` | `PAY-RFD-*` | Refund Record → Order lock |
| Notification unknown result reconcile | `FR-ADM-021`, `FR-EML-*` | `recovery.exception.execute` | `EML-*` | same Attempt / provider key |
| Consistency Review | `UF-XFN-003`, `FR-ADM-021` | `recovery.review` / `recovery.exception.execute`（resolve） | `PAY-REC-*`,`TQR-REC-*`,`KRK-REC-*` | dedupe_key unique + unresolved index |

全critical mutationは `INV-010-01〜10`、`DI-030-001〜012` の関連Invariantを維持し、DB constraintをapplication-only checkで代替しない。

---

# Part XVIII — Hono Handler / Service / Repository Boundary

## 58. Handler responsibility

Route handlerは次だけを行う。

1. path/query/body Zod parse
2. middlewareで構築済みPrincipal取得
3. request context / idempotency context取得
4. service呼出し
5. Domain result → HTTP response mapping

Handlerへraw SQL、Stripe business orchestration、Role判定を分散させない。

## 59. Service responsibility

Serviceはoperation-specificに:

- authorization precondition再確認
- Domain Rule
- transaction orchestration
- external call分割
- Business Cause idempotency
- consistency review creation

を所有する。

## 60. Repository responsibility

RepositoryはSPEC-100のphysical schema / lock primitiveを明示的に実装する。

例:

```text
acquireEntryAllocationAndCreateOrder()
acquireKaraokeHoldAndCreateOrder()
bindCheckoutAndAwaitPayment()
confirmEntryPurchase()
confirmKaraokePurchase()
confirmGoodsPurchase()
consumeEntryTicket()
consumeKaraokeTicket()
completeGoodsHandoff()
completeAdministrativeGoodsHandoff()
updateEntryOfferingSalesConditions()
updateKaraokeSalesConfiguration()
adjustGoodsInventory()
reconcileCheckoutAttempt()
reconcilePaymentConfirmation()
reconcileRefundResult()
reconcileNotificationUnknownResult()
resolveConsistencyReviewCase()
```

「汎用save(entity)」だけでcritical lock orderingを隠さない。

---

# Part XIX — Acceptance Criteria

## 61. API acceptance

実装は少なくとも次を満たさなければならない。

1. `/api/v1`とnamespaceが一貫している。
2. Hono RPC / Zodを使用し、webhook raw routeをRPCから分離する。
3. Browser / React SPAがBusiness DBを直接writeしない。
4. Internal bigint IDをwireへ出さない。
5. Moneyはdecimal string + ISO currency。
6. Protected operationごとにNeon AuthをServer-side verifyする。
7. owner mismatchとnot foundをself APIで404へ統一する。
8. Staff / AdminはRole + CapabilityをRequestごとに再評価する。
9. Purchase startはClient price / owner / payment resultを信用しない。
10. Stripe network call中にDB transactionをopenしない。
11. Active Checkout最大1件をpartial uniqueとservice logicの両方で守る。
12. Browser ReturnはOrder state readだけでBusiness Confirmation triggerにしない。
13. Webhook raw bodyを保持し署名検証する。
14. Event ID dedupeとcurrent Stripe authority revalidationを行う。
15. Entry / Goods capacityはSPEC-100 row lock / counter constraintを使用する。
16. Karaoke Holdは45分、Payment 30分、Safety Buffer 5分を変更しない。
17. Karaoke overlapはGiST exclusionを必須fallbackとして使用する。
18. cancellation後Slotを`AVAILABLE`へ戻さない。
19. QR Payload `r39x1.ent|krk.<43>`を変更しない。
20. QR lookupはkeyed digestを使用しraw tokenをlogしない。
21. Check-inはTicket row lock + conditional transition + unique Check-inでsingle-useを守る。
22. Check-inをpreview/approveの二段階Client authorityに分けない。
23. Check-in outcome名をSPEC-080からrenameしない。
24. `40001/40P01/55P03`だけを標準retryable DB transaction errorとし、constraint violationをblind retryしない。
25. `REVIEW_REQUIRED` / Consistency Reviewを通常成功に見せない。
26. Polling / reloadで新Order / Ticket / Reservation / Handoffを作らない。
27. Transport Idempotency KeyとDomain Business Causeを分離する。
28. Known concurrency loserを500へ一律変換しない。
29. DB outageをempty / sold out / unknown tokenに偽装しない。
30. Critical endpointからRequirement / Rule / Flow / Page / DB primitiveへ追跡可能である。
31. Entry Ticket Offering / Karaoke Sales Configuration mutationはそれぞれ`entry_sales.manage` / `karaoke_sales.manage`をrequired Capabilityとし、`tickets.manage.read` / `karaoke_slots.manage` / `recovery.exception.execute`を代替authorityにしない。
32. Sales configuration mutationはheld + committed counterをClient authorityにせず、capacity / period invariantをserver-sideで再評価する。
33. Admin Sales Configuration operationをSlot individual state editorとして使用しない。
34. `Administrative Handoff Completion`は`goods_handoff.manage`だけを必要とし、`goods_handoff.execute`を借用しない。server current `PENDING` + `FULFILLABLE`の場合だけ一度だけ成立する。
35. Admin Goods Handoffはgeneric state editorを提供せず、direct VOID / undo / reopen / reset / `COMPLETED -> PENDING|VOID`を成立させない。
36. Staff Goods Handoff previewは対象受け渡しに必要な最小情報だけを返し、raw Email / Internal ID / raw QR token / unrelated historyを返さない。
37. 各Admin listは§48.3のallowlist queryだけを受け、任意sort / raw filter / client-side全件filterを提供しない。
38. Admin authoritative readは`DRAFT` / `ARCHIVED` content、current counters、Slot / Scope current stateをPublic APIと区別して返す。
39. 全canonical method / pathはexactly 1つの`API-*` Operation IDを持ち、Log / Audit / MetricがそのIDをexactに参照できる。
40. Recoveryは本仕様§48.5または上流で明示されたoperation-specific commandだけを使用し、generic state mutation / arbitrary SQL / constraint disableを提供しない。
41. Recovery commandはsame Business Cause / Provider keyを維持し、result unknownをsuccessへ変換せず、raw provider bodyを返さない。
42. Notification unknown result reconcileはsame Attempt / provider keyだけを反映し、new provider key / recipient変更 / blind resendを行わない。
43. Consistency Review resolutionはpost-verificationなしのmark-fixedを提供せず、source historyを削除しない。
44. `API-ADM-GDS-005` Inventory adjustmentはClientからreason code / free textを受け取らず、serverがfixed `ADMINISTRATIVE_CAPACITY_ADJUSTMENT`を導出し、same-transaction Audit Eventへsigned adjustment quantity / safe before/after counters / resultと共に永続化する（`SPEC-160 §28.1`, `OBS-GDS-002,004,005`）。
45. 全canonical Operation IDは§56.1でexactly 1つのrate limit classを持つ。`429` は `Retry-After`付きで `RATE_LIMIT_EXCEEDED`、rate limit store判定不能は `503 TEMPORARY_UNAVAILABLE` を返し、どちらもDomain stateを変更しない。
46. Transport Idempotencyのreplay記録は業務DBの `app.idempotency_records` だけに保存し、業務更新と同じtransactionで書く。例外は `API-IDM-004` の2つの最小のtransaction（記録だけを書く）で、業務更新を伴わずに成功するNOOPでは応答の前に、§30 `API-ORD-002` の `AWAITING_PAYMENT` のOrderではProvider操作の前に記録を確定し、後者の解放のtransactionでは記録を重ねて書かない。ただし、FAQ・Announcementの命令とPATCHのNOOP（§46.1 の5）、§46 `API-ADM-CNT-002` のEventのPATCHのNOOP（`UCR-110-030`）、§47.1 のSponsor LogoのPATCHのNOOP（`UCR-110-032`）、および §48.1 `API-ADM-ENT-SALES-003` のNOOP（`UCR-110-028`）は最小のtransactionを置かず、lockして判定したtransactionで記録と `NOOP` のAuditを書き、Auditの書込みが失敗すれば記録も残さずrollbackする（`API-IDM-004`）。応答body・Checkout URL・個人情報・raw keyを保存せず、保持期間は24時間とする（§18.1）。DB障害による保存の失敗は既存の `503 DATABASE_TEMPORARY_FAILURE`（一意制約の競合は `API-IDM-009`、その他の制約違反は §50）、処理中の同じkeyは新しいerror codeを作らず、`IDEMPOTENCY_KEY_REUSED` または既存結果への収束とする。
47. `API-IDM-011` の対象Operation（§18の対象一覧と `API-ADM-EML-004/005`）で `Idempotency-Key` が欠落、または16〜128文字の印字可能ASCII（0x20〜0x7E）でない場合は、認証・認可の失敗を先に返したうえで `400 VALIDATION_FAILED`（`details: null`）とし、Domain stateと記録（§18.1）を変更しない。受信した値は正規化せずに検証し、同名headerの複数指定は連結した1つの値として扱う（`API-IDM-011`）。
48. Owner / Admin listのcursorは §12 `API-QRY-005` のとおり署名・検証し、形式・長さ・署名・鍵version・Operation ID・sort mode・filterの不一致を `400 VALIDATION_FAILED`（`details: null`）とし、先頭pageへ黙って戻さない。
49. `API-AUTH-003` の再select 0件は500ではなく、Caseをcommitした後の `409 CONSISTENCY_REVIEW_REQUIRED` であり、0件を観測したtransactionではProfileを作らず、内部reason・Auth Subjectを返さない（`REL-AUTH-009`）。
50. `API-PUB-001`〜`005`・`012` は §26.1 のとおり返す。FAQ・Announcement・Sponsor Logoは `PUBLISHED` の行だけをserver-sideのquery条件で返し、Publication Stateを持たないEventとEntry Ticket Offeringは当該Eventの行を返す。未設定値は `null` のまま返す。Eventが0件のとき、一覧（`002`・`003`・`005`・`012`）は `items: []`、単一resource（`001`・`004`）は `404`。非公開と不存在のAnnouncementは区別せず `404`。Eventが2件以上なら行を選ばず `500`、未知queryは `400`、DB障害は `503 DATABASE_TEMPORARY_FAILURE`、schemaを満たさない行は `503 TEMPORARY_UNAVAILABLE` であり、空成功に偽装しない。
51. Public Referenceは §9 のとおり扱う。応答は常にcanonical UUIDで返す。requestの大文字・小文字の表記は同じ参照として小文字へ正規化し、nil UUID・max UUIDを含むcanonical UUIDでない値は存在確認の前に `400 VALIDATION_FAILED` とする。list cursorに含めるPublic Referenceも同じ形式とする（§12 `API-QRY-005`）。
52. `API-PUB-010`・`011` は §26.2 のとおり返す。Publication Stateを持たないGoodsは当該Eventの全件を返し、`SUSPENDED`・販売期間外・在庫0のGoodsも販売状態（`availability` と `unavailable_reason`）で表す。Goodsの購入Operationがroute registryにないreleaseでは、販売期間内のGoodsを `ENABLED` でも `SALES_STOPPED` とする（販売開始前は `SALES_NOT_STARTED`、販売終了後は `SALES_CLOSED` が `API-PUB-GDS-003` の判定順で先に当てはまる）。counter・残数・`sale_control_state` は返さない。Eventが0件のとき一覧は `items: []`、詳細は `404`、2件以上なら `500`。存在しないGoodsの詳細は `404`、canonical UUIDでない `goods_ref` は照会前に `400`。Goods Inventory行の欠落とschemaを満たさない行は `503 TEMPORARY_UNAVAILABLE`、DB障害は `503 DATABASE_TEMPORARY_FAILURE` であり、空成功に偽装しない。
53. `API-PUR-ENTRY-001` の不成立は、Conflictの対応（`UCR-110-016`）のとおり、reasonsの先頭に対応する1つのcodeと `details: null` で返す（`NOT_PUBLIC_OR_NOT_FOUND` は `404`、`SALES_NOT_STARTED`・`SALES_STOPPED` は `409 STATE_CONFLICT`、`SALES_CLOSED` は `410`、`SOLD_OUT`・`INSUFFICIENT_QUANTITY` は `409 SOLD_OUT`、`PURCHASE_LIMIT_EXCEEDED` は `409 PURCHASE_LIMIT_EXCEEDED`）。どの不成立でもOrder・Allocation・Order Item・replay記録を作らず、Offeringのcounter（`held_quantity`・`committed_quantity`）を変更せず、`item_failures` を返さない。段階3のcounterは `SPEC-140` `SEC-ABU-029` (4) のとおりである。`quantity` が `2147483647` を超える要求はZodで `400 VALIDATION_FAILED` とし、段階3を評価も記録もしない。
54. SQLSTATE `57014`（statement timeout）は §50 のとおり扱う。明示的なtransactionで `COMMIT` より前の文の `57014` は未commitとして `ROLLBACK` し、その書込み（replay記録を含む）を残さない。`COMMIT` への `57014` はcommitの成否不明（§51）とし、未commitと断定しない。その再判定は、記録を作るOperationでは同じ `Idempotency-Key` と記録、Check-inなど記録を作らないOperationでは §52 の既存の照合契約による。Operationを完了できない `57014` は、読取りのOperationでもtransactionの中でも `503 DATABASE_TEMPORARY_FAILURE`（retryable）とし、空の一覧、`404`、在庫0、不成立、`500` に変換しない。ただし部分障害の定め（§31 `notification_summary: null`）とWebhookの結果の表（§32.2）を優先する。Honoは自動retryしない（`UCR-110-017`）。
55. 当該Eventの販売設定の `currency` は1種類とする（`SPEC-030` `BR-SAL-009`）。`API-ADM-ENT-SALES-003`・`API-ADM-GDS-004`・`API-ADM-KRK-SALES-003` は、他の販売設定のいずれの `currency` とも一致しない `currency` への変更を `422 DOMAIN_RULE_VIOLATION` で拒否する（混在した状態では、既にある `currency` へ揃える変更を受け付ける）。`API-PUR-CART-001` は、lock後に読めたItemのうち非公開でない（`NOT_PUBLIC_OR_NOT_FOUND` に当たらない）Itemの `currency` が2種類以上あれば単一Orderへ束ねず、Order・Allocation・replay記録を残さずに `500 INTERNAL_ERROR` とする（`UCR-030-002`）。
56. `API-ORD-001` と `API-ORD-003` は §31 の形で返す。一覧は `limit` と `cursor` 以外のqueryを `400` とし、cursorを本人のBusiness Profileに結び付け、別のProfileのcursorを `400 VALIDATION_FAILED` とする。`outcome` は §31 の対応で導き、`receipt` は支払完了済みのPayment BindingにReceipt URLがある `CONFIRMED` のOrderだけ、`entitlements` は `CONFIRMED` のOrderだけが値を持つ。Internal ID・Stripe ID・宛先を返さない（`UCR-110-019`）。
57. `API-ORD-002`（Entry・Goods・複合）は §30 の表のとおり判定する。`PREPARED` はCheckout Attemptが0件か全件 `FAILED` の場合だけProviderを呼ばずに取り消し、それ以外の `PREPARED` とProviderの結果不明は `424 STRIPE_TEMPORARY_FAILURE`、成功Paymentとlock後の前提の変化は `409 STATE_CONFLICT` とし、いずれもOrder・資源を変えず、`REVIEW_REQUIRED` にしない。同じkeyで別の要求の有効な記録があれば、状態別の判定より先に `409 IDEMPOTENCY_KEY_REUSED` とする（§30 手順1）。記録（§18.1）は §30 の手順に従う。`PREPARED` の `424` と、手順1で判定が決まる終端Stateの `409` は記録を作らない。`AWAITING_PAYMENT` で手順2の後に決まる `424`・`409`（Providerの結果不明、成功Payment、lock後の前提の変化）は、手順2で確定した記録を残し、同じkeyの再送はreplayとしてその時点の状態から判定し直す。Provider呼出しはDB transactionの外で行う。`AWAITING_PAYMENT` のOrderでは、Provider呼出しの前に記録だけを書く最小のtransactionで記録を確定し、同じkeyの別の要求（別のOrderを含む。同時要求を含む）はActive Checkoutを失効させずに `409 IDEMPOTENCY_KEY_REUSED` とする。成功は初回・replayとも `200` で、`data` は `API-ORD-001` のitemの形とする（`UCR-110-020`）。
58. `API-ORD-002` の解放でcounterが不足した場合は、Order・Allocation・counter・Goods Order Itemを変えず、Caseをcommitしてから `409 CONSISTENCY_REVIEW_REQUIRED`（`details: null`）を返し、解放のtransactionでは記録を書かない（§30の手順2で確定した記録は残る。`SPEC-150` `REL-REC-018`、`UCR-150-006`）。
59. Entry Ticket Offering、Karaoke Sales Configuration、Goodsの `name` は `SPEC-030` `BR-SAL-010` に従う。`API-ADM-ENT-SALES-003`・`API-ADM-KRK-SALES-003`・`API-ADM-GDS-004` は、Bodyの `name` をtrimしてから検証してtrim後の値を保存し、反する値を補正せず `400 VALIDATION_FAILED` で拒否する。購入開始は、作るOrder Item Snapshotの名称が規則に反する場合、Order・Allocation・Hold・replay記録を残さずに `500 INTERNAL_ERROR` とする（§28、`UCR-030-005`）。
60. 販売設定の価格、Order Item Snapshotの単価と小計、Orderの合計は `SPEC-030` `BR-SAL-011` の金額の上限（通貨の最小単位で99,999,999以下）に従う。`API-ADM-ENT-SALES-003`・`API-ADM-KRK-SALES-003`・`API-ADM-GDS-004` は、上限を超える `unit_amount` を補正せず `400 VALIDATION_FAILED` で拒否する。購入開始は、作るSnapshotの単価が上限を超える場合は `500 INTERNAL_ERROR`、合計が上限を超える場合は `422 DOMAIN_RULE_VIOLATION`（`details: null`）とし、いずれもOrder・Allocation・Hold・replay記録を残さない。合計が上限を超える要求は、購入開始の事前確認で合計の超過が分かれば段階3の共有商品枠を記録しない（§28、§24.1、`UCR-030-006`）。
61. `API-WHK-001` の応答は §19 / §20 のenvelopeを使い、成功（`PROCESSED`・`IGNORED` の処理結果と、`PROCESSED`・`IGNORED`・`REVIEW_REQUIRED` のReceiptがある重複、`REVIEW_REQUIRED` の処理結果）は `200` でbodyが `{"data":{},"meta":{"request_id":…}}`、署名の欠落・不正・tolerance外と署名検証の成功の後の拒否（§32 手順5）は `400 WEBHOOK_SIGNATURE_INVALID`（§21、Receiptを作らない）、Receiptを保存できないDBの一時障害は `503 DATABASE_TEMPORARY_FAILURE`、`FAILED_RETRYABLE` は `500 INTERNAL_ERROR`（`retryable: true`）である（`UCR-110-021`、`UCR-140-005`）。
62. `API-WHK-001` は、`REVIEW_REQUIRED` のReceiptがある同じEvent IDの再受信に業務処理をせず `200` を返す。`RECEIVED` のReceiptがある同じEvent IDの再受信は業務処理を重ねて開始せず、`updated_at` が8秒（`SPEC-150` §9）より古い場合に限り、条件付き更新に勝った1つのrequestだけが同じEvent / Business Causeとして引き継ぎ、それ以外は `503 TEMPORARY_UNAVAILABLE` とする。Receiptの結果の確定は、作成・引き継ぎ・読取りのときの `processing_state` と `updated_at` を条件とする条件付き更新で行い、0行のrequestは確定せず、Domainの変更をROLLBACKして `503 TEMPORARY_UNAVAILABLE` とする（hard deadlineで応答を返した後に残った処理は、応答を返さない）。`SPEC-150` §27・§42 のworkerの確定も同じ条件による（§32 手順8・9・16、`UCR-110-022`）。
63. `API-CHK-001` は §29 の「手順4〜11の分岐の応答」のとおり返す。新しいAttemptを作るか起点を記録してStripeを呼ぶ場合にAllocation / Holdが有効でない、または `FAILED` の後の販売Rule再評価が成立しない場合は `409 STATE_CONFLICT`、起点が記録済みの `PENDING` と `UNKNOWN` のAttemptはAllocation / Holdの有無によらず `424`、Sessionが作られないことが確定した失敗は `500 INTERNAL_ERROR`（`retryable: false`。同じkeyの以前のcallの結果が不明なら `UNKNOWN` として `424`）、`PENDING`・`UNKNOWN` のAttemptのtransaction Bの再検証の不成立は `424 STRIPE_TEMPORARY_FAILURE`、transaction BとAttemptの結果を記録するtransactionの失敗・成否不明は `503 DATABASE_TEMPORARY_FAILURE`、別のOrderとのSession IDの衝突は読取りと一意制約のどちらで見つけても `500 INTERNAL_ERROR`（`retryable: false`）、この要求のAttemptが同じSessionで既にbindされ `AWAITING_PAYMENT` なら手順12の確認の後に `200`（`reused: true`）、その他の解決済みのAttemptは `500 INTERNAL_ERROR`（`retryable: false`）、手順6〜7の結果の記録（Order → Attemptのlockの後、`FAILED` は `PENDING` からだけ、`UNKNOWN` は `PENDING`・`UNKNOWN` からだけ変える）でAttemptが既に変わっていた場合はAttemptを変えずに `424 STRIPE_TEMPORARY_FAILURE`、手順4でOrderが `PREPARED` で最新のAttemptが `SUCCEEDED` かつそのPayment Bindingがない場合はProviderを呼ばずに `500 INTERNAL_ERROR`（`retryable: false`）とし、記録（§18.1）を新たに書かない。`FAILED` の後の同じkeyのreplay（購入開始（§28）のreplayを含む）は `PAY-CHK-010` に従い新しいAttemptを作りうる。既存のActive Checkoutの再利用は、StripeのSessionのDB transactionの外の1回のread-onlyの取得の `url` を返し、`open` でなければ `409 STATE_CONFLICT`、取得の一時失敗は `424`、確定的な失敗は `500`（`retryable: false`）とし、取得が失敗した場合と `open` でない場合はNOOPの記録を書かない（§29 手順3、`UCR-110-023`）。
64. §48.3 の日時range（`z.string().datetime()` の `*_from` / `*_to`）はUTC instantとして受け、入力のinstantそのものを両端に含めて比較し、serverで `Asia/Tokyo` の業務日へ広げない。小数秒がmicrosecondより細かい入力は、`from` を切り上げ、`to` を切り下げてから比較し、cursorのfilterの照合（Acceptance 48）にも切り上げ・切り下げの後の値を使う。`from` が `to` より後の場合は、cursorを含む他の検証（Acceptance 48）をすべて通過したときに限り、`400` にせず該当なしのpageを返す。変更前のfilterで発行されたcursorを付けた要求は、範囲が逆転していても Acceptance 48 のとおり `400 VALIDATION_FAILED` とする。`Asia/Tokyo` の業務日での絞り込みはWebが業務日の始まりと終わりのinstantへ変換して送り、Date-onlyの `usage_date`（§48.3.3）はserverが業務日として解釈する（`UCR-110-025`）。
65. `API-ADM-ROL-001`〜`003` は §48 のRole Assignment summaryを返す。同じProfile・Roleのactiveなassignmentへの別keyの付与は `200` の既存結果、Actor自身を対象とする付与・解除とtransactionの中で失効が分かったActorは `403 AUTHORIZATION_DENIED`、最後の有効Administratorを失わせる解除は `409 STATE_CONFLICT`、対象のProfile・Auth Identity・assignmentがない場合は `404 RESOURCE_NOT_FOUND` とし、条件が重なる場合は §48 の判定の順序に従う（`UCR-110-024`）。
66. `API-ADM-ROL-003` のbodyは `{}` のstrict objectとし、未知のfieldは `400 VALIDATION_FAILED`、JSONでないbodyは `400 MALFORMED_REQUEST`、JSONでないContent-Typeは `415 UNSUPPORTED_MEDIA_TYPE` とする（§21、§54）。bodyの検証はRole + Capabilityの確認の後、pathの検証とassignmentの照会の前に行い、bodyの誤りはassignmentを照会せず、段階3を記録しない（`UCR-110-026`）。
67. `API-PUB-006`〜`009` は §26.3 のとおり返す。当該EventのSlotは `state` によらず返し、Slotの販売状態は `API-PUB-KRK-004` の判定順で決める。Karaokeの購入Operation（`API-PUR-KRK-001`）がroute registryにないreleaseでは、`HELD`・`SOLD` 以外のSlotを販売期間・販売設定によらず `SALES_STOPPED` とし、`API-PUB-007` の `available_count` は0になる（販売案内の `API-PUB-006` は `API-PUB-KRK-003` の順で、販売期間外の理由が先に当てはまる）。Slotの業務日とhourは `usage_start` の `Asia/Tokyo` で1つだけに分類する。Eventまたは当該EventのKaraoke Sales Configurationが0件のとき `006`・`009` は `404`、`007`・`008` は `items: []`、いずれかが2件以上なら4 Operationとも `500`。実在しない暦日・形式の違う `{date}` とcanonical UUIDでない `slot_ref` は照会前に `400`、Slotのない業務日は `items: []`、存在しないSlotは `404`。Slotの `state`・`cycle_end`・Exclusive Scope・Hold・Order・Reservationの情報は返さない。DB障害は `503 DATABASE_TEMPORARY_FAILURE`、schemaを満たさない行と、判定・分類に使う値（販売設定の販売期間・Sale Control、Slotの時刻・`state`）が有限の時刻でないか列挙にない行は、応答に含まれるかどうかによらず `503 TEMPORARY_UNAVAILABLE` であり、空成功や `available_count: 0` に偽装しない。件数の判定はSlotの照会より先に行う。
68. Bodyに `expected_updated_at` を定めるoperationは、その値を §10 のcanonical形式だけで受け（それ以外は `400 VALIDATION_FAILED`）、`updated_at` をmillisecondへ切り捨てた値と要求の値の一致で前提を判定する。responseの絶対時刻はmillisecondへ切り捨てて返す。その表の行の `updated_at` は、どの更新でもmillisecondの表記で前値より必ず進む（§10、`SPEC-100` `DB-TIM-004`、`UCR-100-007`）。
69. FAQ・Announcementの管理mutation（`API-ADM-CNT-005`〜`008`・`015`、`011`〜`014`・`016`）は §46.1 の共通契約に従う。命令POSTのBodyは `{ expected_updated_at }` のstrict objectで、PATCHの `expected_updated_at` とともに必須とする。`expected_updated_at` を照合するのは初回の要求の判定の順序の中だけで、その不一致は `409 STATE_CONFLICT` で行を変えない（命令の初回の要求で既に目標stateのNOOPと、同じkeyのreplayは照合しない）（比較と `updated_at` の進め方は `SPEC-100` `DB-TIM-004`、`UCR-100-007`）。同じ `Idempotency-Key` で同じ内容の再送（§18.1 `API-IDM-006` の2のreplay）は判定の順序に進まず、行を変えず、記録とAuditを新たに書かずに `200` で現在の詳細を返す（記録の期限内に、PATCH・命令の成功後に再送しても `expected_updated_at` やstateの判定で `409` にならない）。初回の要求の命令の判定の順序は、`404`、目標stateと同じなら `200` のNOOP（行を変えず、記録を書き、AuditはNOOP）、許可stateでなければ `409`、`expected_updated_at` の不一致の `409`、遷移とする。PATCHできるstateは `DRAFT`・`PUBLISHED` で、`ARCHIVED` は `409`。命令POST・PATCHとも対象の行を `FOR UPDATE` でlockして判定し、別のkeyで同時に同じ命令が届いた場合は後の要求が `200` のNOOPになる（同じkeyで同じ内容の同時要求は §18.1 `API-IDM-009` で直列化され、先の要求がcommitすれば後の要求はreplayになる）。PATCHの判定の順序は、`404`、`ARCHIVED` の `409`、`expected_updated_at` の不一致の `409`、指定した編集Fieldの値（trim後）がすべて現在と同じなら `200` のNOOP（UPDATEせず `updated_at` を進めず、記録を書き、AuditはNOOPで `changed_fields` は空）、それ以外は更新（`changed_fields` は実際に値が変わったFieldだけ）とする。`published_at` は `publish` のたびに設定し直し、`restore-draft`・`archive`・PATCHは保持する。作成・PATCH・3つの命令は同じtransactionで本文を写さないAuditを書き、失敗したらrollbackする。NOOPは記録だけを書く最小のtransaction（`API-IDM-004`）を置かず、lockして判定したtransactionで記録と `NOOP` のAuditを書き、Auditの書込みが失敗すれば記録も残さずrollbackして成功を返さない（同じkeyの再送は初回の要求として判定し直す）。項目の制約、作成の当該Event（0件は `409`、2件以上は `500`）、Announcementのlistの `published_at` がNULLの行を先頭（`NULLS FIRST`）にするsortとcursorは §46.1 のとおりとする（`UCR-110-027`）。
70. Public Contentの管理Operation（`API-ADM-CNT-001`〜`021`）は、DBから読んだ行が応答schema（形と不変条件だけを検査し、本文の長さ・`Cc`・許可originは検査しない）を満たさない場合と、§41 `API-ADM-READ-004` の2のOperationでEventが2件以上ある場合に、応答全体を `500 INTERNAL_ERROR`（`retryable: false`、`details: null`）とし、行を推測値で補わず除外もしない。mutationは返す詳細をcommitの前に検査し、満たさなければrollbackして行の変更・Transport Idempotencyの記録・Auditを残さず、別のtransactionでもAuditを書かない。公開readの `503 TEMPORARY_UNAVAILABLE`（`API-PUB-READ-006`）は変えない。
71. `API-ADM-REC-004` は、確定のtransactionの前提（`SPEC-150` `REL-PAY-017`）が成り立たない場合、確定せず、Orderを `AWAITING_PAYMENT` なら `REVIEW_REQUIRED` にし、Caseを `SPEC-150` `REL-REC-021` で記録してcommitしてから `409 CONSISTENCY_REVIEW_REQUIRED`（`details: null`）を返し、Transport Idempotencyの記録を同じcommitで確定する（同じkeyの再送は現在の状態で評価し直す）。Payment Bindingの更新の一意制約（`23505`）では、確定のtransaction全体（Transport Idempotencyの記録とそのtransactionのAuditを含む）をrollbackして `500 INTERNAL_ERROR` を返し、`SPEC-160` §37 `OBS-AUD-012` のimportant failureのAuditは既存の規則に従って記録する（`UCR-150-011`）。
72. `API-ADM-ENT-SALES-003` は、bodyの型・範囲（§48.1 Body types）に反する値と、編集fieldが1つもないbodyを `400 VALIDATION_FAILED` とし、日時はisoUtc（ミリ秒3桁と `Z`、年は0001〜9999）だけを受ける。期間（`sales_starts_at < sales_ends_at`、両方non-nullの `checkin_opens_at < checkin_closes_at`）の違反は、両方のfieldをbodyで送った場合は `400 VALIDATION_FAILED`、片方だけを送りlockした行の現在の値と合わせて違反になる場合は `422 DOMAIN_RULE_VIOLATION`、`expected_updated_at` はlockした行の `updated_at` をミリ秒へ切り捨てた値と比べ、不一致は `409 STATE_CONFLICT` とする。判定の順序は Transport Idempotency → `404` → `409 STATE_CONFLICT` → `422`（期間 → 定員 → 通貨）とし、値が変わらない要求は行を更新せず `200` で現在のOfferingを返し、Transport Idempotencyの記録とNOOPのAuditをNOOPを判定した同じtransactionで書く（§18.1 `API-IDM-004` の例外）。Bodyに `currency` がある要求は、Offeringをlockする前に初期データの投入と同じadvisory lockを取り、投入と並行しても `currency` を混在させない。`API-ADM-ENT-SALES-001`〜`003` は、DBから読んだ行が応答schemaを満たさない場合（UTCで年0001〜9999の外の時刻を含む）は `500 INTERNAL_ERROR` とし、`003` はcommitの前に検査して何も残さない（§48.1 保存値。`UCR-110-028`）。
73. `API-ADM-CNT-001`・`002` は当該Eventを対象とし、Eventが0件なら `404 RESOURCE_NOT_FOUND` とする。`API-ADM-CNT-002` はEvent行を `FOR UPDATE` でlockして判定し、`expected_updated_at` の不一致は `409 STATE_CONFLICT`、省略時は後勝ち、body片方と現在値を合わせた期間の違反は `422 DOMAIN_RULE_VIOLATION`、値が変わらないbodyは更新せず `200` のNOOP（Auditは `NOOP`）、同じkeyで同じ内容の再送は判定せず `200` で現在のEventを返す。更新とNOOPのAuditは同じtransactionで書き、書けなければrollbackする（`UCR-110-030`）。
74. Sponsor Logoの管理Operation（`API-ADM-CNT-017`〜`021`）は §47.1 に従う。`display_name`・`image_url`・`link_url` はtrimしてから検証してtrim後の値を保存し、反する値（空白だけの値、lone surrogateを含む値、`SEC-WEB-026` の形に反するURL）は補正せず `400 VALIDATION_FAILED` とする。PATCHの `null` は `link_url` だけを受け付ける。管理のlist・detailはEventが0件なら `items: []`・`404` とする。作成はEventが0件なら `409 STATE_CONFLICT`（2件以上は `500`）で行・記録・Auditを作らず、省略した `link_url` は `null`、`sort_order` は `0` とする。同じ `Idempotency-Key` で同じ内容の再送は判定の順序に進まず（Eventの件数、state、`expected_updated_at`、許可origin、NOOPを判定しない）、行を変えず、記録とAuditを新たに書かずに `200` で現在の詳細を返す。PATCHは行を `FOR UPDATE` でlockし、`404`、`ARCHIVED` の `409`、`expected_updated_at` の不一致の `409`、Bodyに `image_url` があれば許可originの照合（外れは `422`）、指定した編集Fieldの値（trim後）がすべて現在と同じなら `200` のNOOP（UPDATEせず `updated_at` を進めず、lockして判定したtransactionで記録と `NOOP` のAuditを書く）、それ以外は更新の順に判定する。`publication` は行を `FOR UPDATE` でlockし、`404`、許可しないcurrent state（既に目標stateの場合を含む）の `409`、`expected_updated_at` の不一致の `409`、`PUBLISH` の保存値と許可originの再検証の `422`、遷移の順に判定し、NOOPはない。許可originの照合が要る要求は、許可originの設定が不正なら `503 TEMPORARY_UNAVAILABLE`、空の設定ならどの画像も `422` とする。`published_at` は `PUBLISH` のたびに設定し直し、他のactionとPATCHは保持する。Auditは同じtransactionで書いて失敗したらrollbackし、名称・URL・Idempotency-Key・`expected_updated_at` の値を写さず、認可を通った後の `400`・`404`・`409`・`422`・`503` と同じkeyのreplayでは書かない（`UCR-110-032`）。
75. `API-PUR-CART-001` は、transaction Aでlock後に読めたItemのうち、販売条件の判定で `NOT_PUBLIC_OR_NOT_FOUND`（`API-PUR-ELG-001`）に当たらないItemの属するEventが2つ以上あれば（非公開と不存在の参照は比べず、応答で区別しない）、他のItemの販売条件・`currency`・§28 の名称と金額の上限の判定より先に、Order・Allocation・replay記録を残さずに `422 DOMAIN_RULE_VIOLATION`（`details: null`）とし、Eventごとに別のOrderへ分けない（`SPEC-030` `BR-ORD-021`、`UCR-030-007`）。`API-ADM-CNT-002` は、CR・LFを含む `name` を `400 VALIDATION_FAILED` で拒否し、どのfieldも変更しない（`SPEC-030` `BR-EVT-006`、`UCR-030-008`）。
76. canonical JSON Operationは、UTF-8として正しくないbyte列（不正な先頭byte、途中で切れた多byte文字、overlong表現、surrogateのUTF-8表現を含む）を含むbodyを、U+FFFDへ置き換えて受け付けず `400 MALFORMED_REQUEST` とし、Domain state・Transport Idempotencyの記録・Auditを変えない。先頭のBOM 1つは読み飛ばし、正しい多byte文字（U+FFFDそのものを含む）は受け付ける（§13.1、`UCR-110-033`）。
77. `API-TKT-001`・`002` は §33 の形で返し、検証済みPrincipalのBusiness ProfileがOwnerで、Orderが `CONFIRMED` のEntry Ticketだけを対象とする（Owner条件とOrder Stateの条件は同じqueryに含める）。一覧はTicket Stateを問わず全件を `issued_at DESC, public_ref DESC` で返し、`limit` と `cursor` 以外のqueryを `400` とし、cursorを本人のBusiness Profileに結び付け、別のProfileのcursorを `400 VALIDATION_FAILED` とする。詳細は、存在しない・他人の・Orderが `CONFIRMED` でないTicketを同じ `404 RESOURCE_NOT_FOUND` とし、query parameterを読まず、Check-inの行があれば `check_in` に `checked_in_at` を、なければ `null` を返す。Ticket StateとCheck-inが食い違っていても保存値を返し、`500` にせず、Caseを作らず、Stateを変えない（受付可否の表示は、`state` が `VALID` で `check_in` が `null` の場合だけ使用可能とする。`SPEC-050` §18.6）。時刻由来のexpirationは評価しない。`state` は保存値をそのまま返して時刻から導かず、`offering.name` は購入時の `item_name_snapshot` とする。issuance ordinalとそれから導ける番号、Internal ID、Owner・Staff・Role Assignmentの識別子、`valid_from`・`valid_until`、QR payload・token、Stripe ID、Eventの情報を返さない。DB障害は一覧を空の一覧に、詳細を `404` に変えず、`503 DATABASE_TEMPORARY_FAILURE` とする（§50、§51。`UCR-110-034`）。
78. `API-WHK-001` は、Payment Bindingへ解決できないSessionの `checkout.session.completed`・`checkout.session.expired` をStripeを照会せずCaseを作らずに、`completed` はReceipt `REVIEW_REQUIRED`（200）、`expired` は `IGNORED`（200）とし、`completed` で取り直したSessionが `complete`・`paid` でなければ `FAILED_RETRYABLE`（500）、Payment Bindingの非activeと `mode`・金額・通貨・correlationの不一致、Order `PREPARED`、未支払側の終端のOrderでは確定せず、Case（`SPEC-150` `REL-REC-021`・`REL-REC-022`）とReceipt `REVIEW_REQUIRED`（200）を同じtransactionでcommitする。`checkout.session.expired` は `SPEC-150` `REL-PAY-019` のとおり `PROCESSED`・`REVIEW_REQUIRED`・`IGNORED`・`FAILED_RETRYABLE` とする（`UCR-150-012`）。
79. `API-TKT-003` が、最初の表示で1件だけQR Tokenを発行し、2回目以降と並行する要求で同じpayloadを返し、`USED` / `CANCELED` / `EXPIRED` では `409 STATE_CONFLICT`、`VALID` でCheck-inがあるTicketと復元できないTokenではQRを返さず新しいTokenも発行せずに §33 のerrorを返し、payloadをlogとerrorに出さない。
81. `API-STF-CHK-001` は、Entry受付期間の外で `OUTSIDE_CHECKIN_WINDOW`（422）を返しTicketとCheck-inを変えない。Ticket StateとCheck-inの不整合では `CONSISTENCY_REVIEW_REQUIRED`（409）を返し、`SPEC-150` `REL-REC-024` のCaseが1件に収束する。同じTicketの並行する要求では1件だけが `CHECKED_IN` となる（`UCR-080-001`）。

---

# Part XX — 他仕様書との境界

## 62. SPEC-120 Email / Notification

本APIはBusiness Confirmation等のtransaction内または同一commit boundaryで `app.notification_requests` を**同一Business Causeにつき最大1件**作成できる。Email provider、template、delivery attempt、retry schedule、send worker、Admin Notificationの `API-ADM-EML-*` operationはSPEC-120がCanonicalに定義する。`API-ADM-REC-006` はSPEC-120のUnknown Result persistence境界を変更せず、same Attempt / provider keyの結果反映だけを行う。

通知失敗をOrder / Reservation / Ticket確定失敗へ戻してはならない。

## 63. SPEC-130 Admin / Staff

本書はserver operationを定義する。Admin / Staff画面、field配置、operational workflow、Capability表示条件、filter semantics、confirmation / stale / response loss UXはSPEC-130。本書のquery allowlist（§48.3）、Admin Goods Handoff command（§48.4）、recovery command（§48.5）はSPEC-130の§30 / §31 / §32 / §51 / §53〜56をHTTPへ写像し、そのbusiness semanticsを変更しない。

`goods_handoff.manage` / `goods_handoff.execute`、`entry_sales.manage` / `karaoke_sales.manage`、`karaoke_slots.manage`の分離はSPEC-060 / SPEC-130を変更しない。Administrator → Staff inheritanceを作らない。

## 64. SPEC-140 Security

CORS / CSP / CSRF / rate limit / secret controlの最終値はSPEC-140。ただし本書のAuth verification、mass assignment禁止、webhook signature、secret response minimizationを弱化してはならない。Admin content preview / detailはraw HTMLをtrustedとして実行しない。

## 65. SPEC-150 Reliability / Recovery

retry count / backoff / queue / operator RunbookはSPEC-150。本書§48.5はSPEC-150 §45〜§57のoperation-specific precondition / allowed action / forbidden actionをHTTPへ写像し、retryability分類、Business Cause、Consistency Review boundaryを変更しない。Notification retry / cancelはSPEC-120の `API-ADM-EML-004/005` を使用する。

---

## 66. 上流仕様変更要求

本改訂はAPI Canonical Ownerの範囲で、次の既知UCRが要求するcontractをcanonical化した。UCR提案をそのまま実装contractとして採用したのではなく、`SPEC-060` / `SPEC-130` / `SPEC-150` のcanonical semanticsへ接続したcontractとして定義した。

| UCR | 対象 | 本改訂での扱い |
|---|---|---|
| `UCR-130-001` | `SPEC-060` | 前提Capability `entry_sales.manage` / `karaoke_sales.manage` は既存canonical。本書はそのAPI contractを定義 |
| `UCR-130-002` | `SPEC-110` | §48.1 / §48.2 でEntry Ticket Offering / Karaoke Sales Configurationのlist / detail / allowlisted updateをcanonical化 |
| `UCR-130-003` | `SPEC-110` | §40 `API-STF-GDS-002`、§48.4 `API-ADM-HOF-001〜003` でStaff preview / Admin read / explicit completionをcanonical化 |
| `UCR-130-004` | `SPEC-110` | §48.3 でAdmin list query allowlistをcanonical化 |
| `UCR-130-006` | `SPEC-110` | §41 / §46〜§48 でmissing Admin read（Slot / Scope / Goods / Event / FAQ / Announcement）をcanonical化 |
| `UCR-150-001` | `SPEC-110` | §48.5 `API-ADM-REC-003〜007` でoperation-specific recovery commandをcanonical化 |
| `UCR-170-001` | `SPEC-110` | §41 / §46〜§48 の全canonical routeへ一意な`API-*` Operation IDを付与 |

以下は本仕様のAPI contract範囲外であり、要求元仕様の改訂で扱う。

- `UCR-130-005`（operational index）: `SPEC-100` のCanonical Owner範囲。本書§48.3のquery contractを前提に、実query plan / selectivityの証拠後に判断する。
- `UCR-150-002`（recovery page wiring）: `SPEC-130` のCanonical Owner範囲。§48.5のoperationがCanonical化された後、`SPEC-130` がcurrent precondition / capability / confirmation付きで接続する。

本書作成時点で、必須上流仕様間にSPEC-110が解消不能な矛盾は確認されなかった。

### UCR-110-001 — INCORPORATED

本改訂で要求をCanonical本文へ反映した。旧提案ではなく次の契約を使用する。

| 要求 | Canonicalな解決先 |
|---|---|
| 複数Item／All-or-Nothing／複合Purpose | `API-PUR-CART-001`、既存単品互換Operation、SPEC-100 `DB-ORD-004`／`DB-TXN-005` |
| Orderの4値Purpose | `API-ORD-003`、§48.3.1の一覧query |
| Sponsor Logo | `API-PUB-012`、`API-ADM-CNT-017〜021`、SPEC-100 §13.4 |
| 本人別Purchase Limit表示 | `API-PUR-ELG-001`（private／no-store、参照のみ） |
| Notification表示 | `API-ORD-003.notification_summary`、SPEC-120 §7.2 |

関連 `UCR-100-001〜003` もSPEC-100本文へ反映済み。Display nameは `API-AUTH-002/004` に具体化する。`UCR-130-005` は従来どおり `DEFERRED_NONBLOCKING` であり、未採用Indexを実装契約にしない。

### UCR-140-002 — INCORPORATED

`SPEC-140` が記録した「405・415に対応する公開エラーコードの不在」を、本改訂（v2.2.0）で §21 に反映した。405 は `METHOD_NOT_ALLOWED`、415 は `UNSUPPORTED_MEDIA_TYPE` とし、どちらも `Retryable=No` である。405 には `Allow` headerを付ける。`MALFORMED_REQUEST` のHTTP statusを上書きして代用しない。

同時に、lock timeout（`55P03`）を標準retryable DB transaction errorとする `SPEC-150` の `UCR-150-003` を §50 とAcceptance 24へ反映した。

### UCR-140-003 — INCORPORATED

`SPEC-140` が記録した共有rate limitの契約（`UCR-140-003`）のうち、本書が所有する部分を本改訂（v2.3.0）で反映した。

- §21: `429 RATE_LIMIT_EXCEEDED`（`Retry-After`必須、`Retryable=Yes`）を追加し、rate limit storeが利用できない場合を `503 TEMPORARY_UNAVAILABLE` に含めた。
- §24.1: rate limitの評価位置（段階1・段階1b・Authentication-failure guardの評価・段階2・resource key）を、§24の手順1〜9の順序を変えずに定義した。
- §56.1: 全canonical Operation IDのrate limit class割当を追加した（`API-RLC-001`〜`007`）。classを持たないOperationをReadyにしない。
- §56.1（PR #41 第6回レビュー）: `API-STF-GDS-002`（read-only）を `goods_handoff` から `self_read` へ移し（`API-RLC-005`）、`purchase_checkout` のresource referenceを定めた（`API-RLC-006`）。§24.1 は、guardの評価をtoken検証失敗時の1回の評価とし、`auth_form_proxy` の段階1bと、複数Itemのcartの段階3を追加した。
- §24.1 / `API-RLC-006`（PR #41 第7回レビュー）: 購入開始に、段階3の前の購入可否の事前確認を追加し、不成立の要求が共有商品枠を消費しないようにした。UUID参照はlowercase canonical形式へ正規化してから評価する。token検証は、構造検査と署名検証枠（`SEC-ABU-033`）の後に、失敗時だけguardを評価する。
- §24.1 / §56.1 / `API-RLC-006` / `API-RLC-007`（PR #41 第9回レビュー）: 購入開始の認可確認が `purchase.start` の確認であること（owner relationは持たない）を明記し、事前確認と段階3の位置を一意にした。`purchase_checkout` 以外のresource ruleを持つ全classの全Operationについて、段階3の参照を表（`API-RLC-007`）で定めた（参照を持たないOperationの扱いを含む）。owner relationを持つself operationの段階3は、存在確認を兼ねるowner-safeな取得の後とした。guardの署名検証に同時検証slotと制限枠のIPごとの上限を加え（`SEC-ABU-033`）、JWKSを再取得できない場合を `503 AUTH_SERVICE_TEMPORARY_FAILURE` に統一した。

### UCR-RLM-IMPL-006 — INCORPORATED

`UCR-140-003` の実装で、段階1の `429` / `503` がCORS処理より前に返るため、Browserが `Retry-After` を読めない問題が見つかった。`SPEC-140` が `SEC-ABU-025`（v2.4.0）で規則を定め、本書は §21 からそれを参照する。API Operation、Capability、状態は追加・変更しない。

### UCR-110-002 — PARTIALLY INCORPORATED

- **Status:** `PARTIALLY_INCORPORATED`。要求2（許可routeの一覧）は、PR #41 のレビューを受けて §23.1 の許可表（15経路）、§56.1、`API-RLC-004` として本文へ取り込み済みで、現在の契約は本文を正とする。要求1（Google OAuth callbackが `/auth/*` を経由するかの外部確認）は、確認項目を `SPEC-180` §17.2 #7 に追加済み（PR #41 第9回レビュー。確認結果は未取得）で、要求3（経由する場合のClass割当）は確認結果に依存して未解決のまま `PROPOSED` であり、実装契約ではない。確認結果が出るまで、実装は §23.1 の表にない経路・Class割当を追加しない
- 対象: SPEC-110 §23.1（`/auth/*` proxyの限定allowlist）と §56.1（rate limit class割当）。`SPEC-140` §68 / `SEC-ABU-027` / `SEC-ABU-028` に関連する。
- 現在の仕様: §23.1 は `/auth/*` を「採用SDKと4認証方式に必要なProvider APIへallowlist」としているが、公開するmethod / pathの一覧は本書にない。§56.1 は `GET /auth/get-session`、`GET /auth/token`、`POST /auth/sign-out`（`auth_session`）と `GET /auth/verify-email`、`GET /auth/magic-link/verify`（`auth_callback`）を個別に割り当て、それ以外を「上記以外の許可されたroute」（`auth_form_proxy`）とするが、「許可されたroute」の集合の正は実装の `AUTH_ROUTES` だけである。また、Google providerの登録callbackは「Neonが指定する正規Auth callback」とされるが、そのcallbackがHonoの `/auth/*` を経由するか、経由する場合のmethod・path・Classは本書にも `SPEC-140` にも定義がない。allowlistにないpathは `public_read` classで評価される（`SEC-ABU-018`）。
- 要求する変更:
  1. Neon AuthのGoogle OAuth callbackがHonoの `/auth/*` を経由するかを、外部事実として確認する（`SPEC-180` §17.2 に確認項目を追加する。本書は結果を捏造しない）。**PR #41 第9回レビューで `SPEC-180` §17.2 #7 として追加済み**（全4認証方式の必須契約に従うProduction promotion gate。`INF-RLS-008`。Googleログインの無効化・未提供による省略は認めない）。確認結果は未取得である。
  2. `SPEC-110` に、許可する `/auth/*` routeの一覧（method、path、rate limit class）を表として定義し、実装の `AUTH_ROUTES` をその派生にする。一覧にないpathは404とする。
  3. OAuth callbackが経由する場合は、メールのリンクの認証完了GETと同じ理由（共有IPの多数の利用者が同時に認証を完了する。tokenではなくProviderが検証するstateで保護される）で `auth_callback` に割り当てる案を採る。経由しない場合は、「Hono経由ではなく、本書のrate limitの対象外である」ことを本書に明記する。
- 理由: callbackが定義のないpathになる、または `auth_form_proxy` / `public_read` の低いIP上限を共有すると、共有NATの会場Wi-Fiで来場者がGoogleログインを完了できなくなる。また、許可routeの一覧が仕様にないと、routeの追加・削除がClass割当と対応づけて検証されない（`API-RLC-001`）。
- 変更しない場合の影響: Googleログインの完了が共有IPの上限に阻まれる、または実装がallowlistを独自に拡張して仕様と乖離する。全4認証方式が必須であるため、外部事実の確認（上記1）が済むまでProduction promotionできない（`SPEC-180` `INF-RLS-008`）。
- 影響を受ける可能性がある仕様書: SPEC-140, SPEC-170, SPEC-180

### UCR-110-003 — INCORPORATED

- **Status:** `INCORPORATED`。要求1〜5は、本改訂（v2.4.0）で §18.1（`API-IDM-003`〜`API-IDM-010`）、§51、§52、Acceptance 46、`SPEC-100` v2.3.0 の §43.1（`DB-IDM-001`〜`DB-IDM-003`）と §45.6・§47・§48・§62・§67〜§70、`SPEC-170` v2.4.0 の §28.1（`TST-IDM-004`〜`TST-IDM-008`）・§78へ反映した。現在の契約は本文を正とし、以下の要求はその経緯の記録である。新しいerror code・state・Capability・Operationは追加していない。要求のうち「purgeの関数・job・roleは追加しない」は、期限切れの行が表に残ることを意味する（件数は小さい。増加が問題になれば別のUCRで扱う）
- 対象: SPEC-110 §18（Transport idempotency input）、§51、§52。`SPEC-100`（Transport Idempotencyのreplay記録の物理設計）、`SPEC-170` §28。
- 現在の仕様: §18 は、同じPrincipal + Operation ID + normalized request fingerprint + 同じkeyなら同じtransport resultを返してよく、同じkeyで別内容なら `409 IDEMPOTENCY_KEY_REUSED` とする。`API-IDM-001` は、記録が失われてもDomain Business Cause / DB unique relationで重複を防げることを要求し、`SPEC-170` §28 項目5 / `TST-IDM-003` は「idempotency persistence」の障害を試験対象にする。しかし、この記録を**どこに保存するか、何を保存するか、いつまで保持するか、保存に失敗したときと処理中に同じkeyが来たときに何を返すか**は、`SPEC-100`（全表と §48 のtransaction一覧）、`SPEC-110`、`SPEC-140`、`SPEC-150`、`SPEC-160` §11（fingerprintは相関専用で判定に使わない。`OBS-COR-005`）、`SPEC-180`（Redisはrate limit専用で、永続化なし、保存値はHMAC hash済みkeyと時刻だけ。`INF-RLS-003`、`INF-RLS-007`）のいずれにも定義がない。
- 要求する変更:
  1. **保存先:** 業務DBの新表 `app.idempotency_records`（`SPEC-100`）とする。業務の最初のcommitと同じtransactionで1行を書き、Redisや業務表ごとの列は使わない。`SPEC-180` の基盤・Secret・runtime roleの権限は変えない。記録を作る対象は `Idempotency-Key` を受けて処理するOperationとし、Check-inはHeaderを受けても作らない（Ticket consume-onceがCanonicalである）。
  2. **保存項目:** Principal（Business Profile）、Operation ID、`Idempotency-Key` のdigest、正規化したrequestのdigest、結果を再構成するための参照、作成時刻、期限だけを保存する。raw key、応答body、Checkout URL、Stripe Session ID、個人情報、QRを保存しない。replay時は参照から**現在の状態で応答を作り直す**。
  3. **保持期間と削除:** 作成から24時間とする。期限後は「記録なし」と同じに扱い、同じkeyの再利用は新しい要求として行を上書きする。物理削除（purge）の関数・job・roleは追加しない。
  4. **保存に失敗したとき:** 記録は業務transactionと同じなので全体をrollbackし、既存の `503 DATABASE_TEMPORARY_FAILURE` を返す。記録が期限切れ・喪失している場合は新しい要求として扱い、Domain Business Cause / DB uniqueが重複を防ぐ。新しいエラーコード・状態は追加しない。
  5. **処理中に同じkeyが来たとき:** 記録のUNIQUEで直列化し、先のtransactionのcommit後に、requestのdigestが同じなら既存結果へ収束、違えば `409 IDEMPOTENCY_KEY_REUSED` とする。先がrollbackなら後の要求が初回になる。「処理中」を示す新しいエラーコード・状態は追加しない。
- 理由: Transport Idempotencyの記録は補助であり、重複防止の本命はDomain側（`API-IDM-001`、`API-IDM-002`、§52）である。記録を業務DBへ同じtransactionで書けば、「業務はcommitしたが記録がない」「記録だけある」という食い違いが生じず、照合が単純である。`SPEC-180` はRedisをrate limit専用のsupporting infrastructureとして永続化なし・限定された保存値に固定しており（`INF-RLS-003`、`INF-RLS-007`）、replay記録の保存先にするには `SPEC-180` と `SPEC-150` §58.1 の変更が要る。24時間は、仕様に値がないため本UCRが決める値であり（利用者の決定）、`SPEC-150 REL-TMO-001` のPayment Deadline 30分・Karaoke Hold 45分の再送窓を超える長さとして選んだ。外部Providerの保証値は根拠にしていない。応答bodyを保存しないのは、Checkout URLを「Customerが遷移するために必要な期間だけ返す」とする §29 と、PIIの二次コピーを増やさない方針（`SEC-PII-013`）に沿うためである。
- 変更しない場合の影響: 実装者が保存先・保持期間・保存項目を推測で決め、仕様と乖離する（Redis流用による `SPEC-180` との矛盾、応答bodyの保存によるCheckout URL・個人情報の複製など）。`Idempotency-Key` 必須Operationの「同じkeyの別内容は `409`」を実装・試験できない。
- 影響を受ける可能性がある仕様書: SPEC-100, SPEC-170（SPEC-120 §36.1、SPEC-160 §11、SPEC-200、SPEC-140、SPEC-150、SPEC-180 は、読んだ結果、変更不要と判断した。SPEC-160 `OBS-COR-005`・`OBS-COR-006` と整合し、SPEC-200 は `ACC-GEN-004` により追加のUCRのstatusをOwner本文で確認する）

### UCR-110-004 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.5.0）で `API-PUR-ELG-001`（購入経路がmountされないkind）と §27 に反映した。`UCR-RELSCOPE-001`（`SPEC-200 §48`）の一部である。
- 対象: SPEC-110 `API-PUR-ELG-001`、§27（Karaoke public availability schema）。`API-PUR-CART-001` と §22、§56.1 は変更しない。
- 現在の仕様: 購入可否の照会と公開availabilityは、販売期間・販売状態・在庫・Purchase Limit・Slotの状態だけで評価し、kindの購入を開始するOperationがreleaseにmountされているかを評価に使わない。
- 要求する変更: あるkindの購入を開始できるOperationが1つもroute registry（`API-RLC-001`）に登録されない（mountされない）releaseでは、そのkindを `SALES_STOPPED`（購入不可）として評価する。既存のreason・error codeだけを使い、新しい状態・reason・error codeは追加しない。
- 理由: プロジェクト所有者の明示的指示（2026-11-13、`SPEC-000 §8` の1）に基づく `UCR-RELSCOPE-001`。購入Operationをmountしないreleaseで販売設定が誤って有効になっても、購入できないkindが「購入可能」と表示されない。
- 変更しない場合の影響: 購入Operationがmountされないkindが購入可能と表示される（購入しようとすると `404`）。
- 影響を受ける可能性がある仕様書: SPEC-130, SPEC-170, SPEC-180, SPEC-200

### UCR-110-005 — PROPOSED

- **Status:** `PROPOSED`。本文（§17、§23.1）と `SPEC-140` は未変更であり、実装契約ではない。現行実装は `/auth/*` の中継応答に `X-Request-Id` と `Access-Control-Expose-Headers` を付けない（段階1・段階1b・body読取り上限の `429` / `503` には `SEC-ABU-025` どおり付ける）。本UCRが本文へ取り込まれるまで、実装はこの挙動を変えない。
- 対象: SPEC-110 §17（Request correlation ID）、§23.1（Neon Auth transport proxy）。CORS headerの値は `SPEC-140` §30 / `SEC-ABU-025` の範囲である。
- 現在の仕様: §17 は全requestへの `request_id` の付与と、response header `X-Request-Id` とJSON error `request_id` の一致を求める。§23.1 は `/auth/*` を `/api/v1` のBusiness response envelopeを持たない中継とし、Provider protocolのbody / status / Cookie / redirect / error semanticsを保持し、`SPEC-140` のOrigin / CSRF / CORS / no-storeを適用するとする。中継応答（Providerの応答を中継したもの、中継が生成する `400` / `403` / `404` / `405` / `415` / `503`、preflightの `204`）に `X-Request-Id` を付けるか、exactなWeb originへの応答に `Access-Control-Expose-Headers` を付けるかは、§17、§23.1、`SPEC-140` のいずれにも明記がない。`SEC-ABU-025` は段階1・段階1b・body読取り上限の `429` / `503` だけを対象とし、`/auth/*` ではそれらに `Access-Control-Allow-Credentials: true` と `Access-Control-Expose-Headers: X-Request-Id, Retry-After` を付ける。
- 要求する変更: 次のどちらかを §23.1 に明記し、CORS headerの値を `SPEC-140` §30 に反映する。
  1. 案A（推奨）: `/auth/*` の中継応答（中継が生成するエラー応答とpreflightを含む）にも、そのrequestの `request_id`（§17）を `X-Request-Id` として付ける。exactなWeb originへの応答には `Access-Control-Expose-Headers: X-Request-Id, Retry-After` を付ける。bodyとstatusはProvider semanticsのままとし、中継のエラーbodyへ `request_id` を追加しない（Business response envelopeにしない）。`X-Request-Id` をProviderへforwardしない。
  2. 案B: 中継応答には `X-Request-Id` と `Access-Control-Expose-Headers` を付けないことを明記し、§17 のresponse headerの規則の対象から `/auth/*` の中継応答（段階1等の `429` / `503` を除く）を除く。
- 理由: 認証（Sign-in、Email確認、Magic Linkなど）は利用者からの問い合わせが多い経路であり、応答の `X-Request-Id` から完了ログ（`http.request.completed`、`http_route` は `/auth/<path>`）を特定できれば調査できる（`SPEC-160` §8、`SPEC-140` `SEC-PII-008`）。Providerの `429` の `Retry-After` は中継されるが、exposeされないためBrowserのSDKは読めず、段階1の `429`（exposeされる）と挙動が分かれる。明記がないまま実装が付ける・付けないを決めると、§17 の「全request」と §23.1 の「Provider semanticsの保持」のどちらを優先するかが実装ごとに分かれる。
- 変更しない場合の影響: `/auth/*` の中継応答とAPIのログをBrowser側から相関できず、認証障害の調査がIPと時刻の突き合わせに依存する。Providerの `429` の `Retry-After` をBrowserが読めない。§17 の適用範囲が不定のまま残る。
- 影響を受ける可能性がある仕様書: SPEC-140, SPEC-160, SPEC-170

### UCR-110-006 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.6.0）で §17 へ反映した（プロジェクト所有者の決定。`SPEC-000` §8）。`SPEC-160` §8（v2.2.1）の記述を揃えた。新しいerror code・state・Capability・Operationは追加していない。
- 対象: SPEC-110 §17。`SPEC-160` §8 に関連する。
- 現在の仕様（改訂前）: §17 は、incoming `X-Request-Id` がcanonical UUIDなら「採用してよい」としており、canonical UUIDの定義がなかった。`SPEC-160` §8 は、Webが有効な既存UUIDを引き継ぐか新規UUIDを生成して `X-Request-Id` としてforwardし、同じ論理HTTP chainのWeb / API logを同じ `request_id` で相関可能にすることを求める。APIが受信値を採用しない実装はこの相関を満たせない。
- 要求する変更: §17 を「採用する」に改め、canonical UUID（小文字、RFC 9562のversion 1〜8とvariant、nil / maxを除く）と、無効な値を生成値で置き換えて記録しないこと、同じ値のrequestも別のrequestとして扱い相関以外に使わないことを明記する。
- 理由: `SPEC-160` §8 の相関要件を満たすため。canonical UUIDを固定長の16進とhyphenに限ることで、log / responseへの注入を防ぎ、log schema・response schema・Audit Eventの `request_id` の形式と一致させる。`request_id` は相関専用であり（`SPEC-140` `SEC-API-023`、`SPEC-160` `OBS-COR-001`、`SPEC-150` `REL-GEN-005`）、Clientが値を選べても認可・冪等性・rate limitの判定は変わらない。
- 変更しない場合の影響: Webが送った `X-Request-Id` とAPIのlogの `request_id` が一致せず、`SPEC-160` §8 の相関が成り立たない。実装ごとに採用の有無と有効な値の範囲が分かれる。
- 影響を受ける可能性がある仕様書: SPEC-160, SPEC-170

### UCR-110-007 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.6.0）で §24.1「段階2とDB accessの境界」へ反映した（プロジェクト所有者の決定。§23 に準拠させる）。§24 の手順1〜9の番号と順序、段階1〜3の位置は変えていない。新しいerror code・state・Capability・Operationは追加していない。
- 対象: SPEC-110 §24.1。§23、§24、`SPEC-060` §8.3 / §18、`SPEC-140` `SEC-AUTH-003`、`SPEC-100` §5.1 に関連する。
- 現在の仕様（改訂前）: §24 は手順3（Email verified check）を手順5（Business Profile resolution）の前に置き、§23・`SPEC-060` §8.3・`SEC-AUTH-003` は、手順3の確認済み状態を `SPEC-100` §5.1 の限定ビュー（DB）の現在状態から得て、JWTの古いclaimに依存しないとする。一方 §24.1 は「DBを参照する最初の手順は手順5」としており、手順3がDBを参照することと矛盾していた。
- 要求する変更: §24.1 の当該段落を、DBを参照する最初の手順が手順3であること、手順3と手順5を同じ1回の読取りで取得してよいが判定は手順3を先に行うこと、Email未確認のIdentityはBusiness Profileを判定せず `403 EMAIL_VERIFICATION_REQUIRED` とすることに改める。
- 理由: 上流 `SPEC-060` §18（Identity検証 → Email確認 → Business Profile）と §8.3、および `API-AUTH-003`（Business Profileがない状態でEmail確認済みを要求する）と整合させるため。手順3をDBより前に置くためにJWTのclaimで判定すると §23 と `AR-AUTH-005` に反し、手順5の後に置くとEmail未確認でBusiness Profileのない利用者へ `403 AUTHORIZATION_DENIED` を返してEmail確認へ誘導できない。
- 変更しない場合の影響: 実装が §23 と §24 のどちらかに反する。Email未確認の利用者に返るerror codeが、Business Profileの有無で変わる。
- 影響を受ける可能性がある仕様書: SPEC-060, SPEC-140, SPEC-170（いずれも本文の変更は不要。`SEC-ABU-017` の段階2は引き続きDB accessの前にある）

### UCR-110-010 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.10.0）で §25 `API-AUTH-003` へ反映した（プロジェクト所有者の決定、2026-11-19。`SPEC-000` §8）。新しいerror code・state・Capability・Operationは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §25 `API-AUTH-003`。§9、§16、§19、§55、`SPEC-030` §9.2 に関連する。
- 現在の仕様（改訂前）: `API-AUTH-003` は Method、Path、Auth、Body `{}`、DB primitive、Success（既存 `200`、新規 `201`）、Idempotency、Trace を定めるが、成功応答の `data` の形を定めていなかった。§19 は単一resourceの成功応答を `{ data, meta.request_id }` とし、§16 は主要success responseをZodで定義することを求める。`API-AUTH-004` は応答を「`API-AUTH-002` と同形」と明記している。
- 要求する変更: `API-AUTH-003` に、Response 201 / 200 として `API-AUTH-002` と同形のprofile（`{ profile_ref, display_name, updated_at }`）を返すこと、新規作成時の `display_name` は `null` としNeon Authの氏名・Emailから補完しないこと（`SPEC-030` §9.2）、既存の場合は既存行を変更せずに返すことを追加する。新しいerror code・state・Capability・Operationは追加しない。
- 理由: 応答の形がないと、実装は §16 / `SPEC-190` `DEV-API-003` のZod応答schemaを仕様なしに決めることになる。`API-AUTH-002` と同形にすれば新しいschemaを増やさず（`API-AUTH-004` と同じ扱い）、Clientはprovision直後に `profile_ref` を得られる。返すのは本人の行だけで §55 に収まり、Internal IDを含まない（§9）。
- 変更しない場合の影響: 実装が `API-AUTH-003` の応答を推測で決めて仕様と乖離する。§16 / `DEV-API-003` のZod応答schemaが実装ごとに決まり、Clientがprovisionの応答から `profile_ref` を得られるかが実装に依存する。
- 影響を受ける可能性がある仕様書: SPEC-170（本文の変更は不要。Test Case IDとmanifestは実装のWork Planが `SPEC-170` §5 に従って割り当てる）、SPEC-200（`ACC-API-004` は変更不要）、SPEC-040 / SPEC-050（provision後の画面遷移。読んだ結果、応答の形に依存する記述はなく変更不要）

### UCR-110-011 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.9.0）で §18（`API-IDM-011`）、§21、Acceptance 47へ反映した（プロジェクト所有者の決定、2026-11-20。`SPEC-000` §8）。新しいerror code・state・Capability・Operationは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §18（Transport idempotency input）、§21、§61 Acceptance 47。`SPEC-170` §26（transport `Idempotency-Key` contract）に関連する。
- 現在の仕様（改訂前）: §18 は `Idempotency-Key: <16..128 ASCII chars>` と対象Operationを定めていたが、対象Operationでheaderが欠落した場合、形式（長さ・文字種）に合わない場合のHTTP statusとerror codeを定めていなかった。§21 の `MALFORMED_REQUEST`（JSON / syntax）と `VALIDATION_FAILED`（Zod / field validation）のどちらに当たるかが本文から一意に決まらなかった。「ASCII chars」が制御文字・DELを含むか、同名headerの複数指定をどう扱うかも定めていなかった。
- 要求する変更:
  1. 対象Operationでheaderが欠落、または形式に合わない場合は `400 VALIDATION_FAILED`、`details: null` とし、Domain stateを変更しない。認証・認可（§24の手順2〜7）の失敗はそれより先に返す。新しいerror codeを追加しない。
  2. 文字種を印字可能なASCII（0x20〜0x7E）とし、制御文字・DEL・非ASCIIを含む値を不正とする。受信した値はtrim・大文字小文字の変換をせずにそのまま検証する（`API-IDM-005` と同じ値）。
  3. 同名headerが複数ある場合は、連結された値を1つの値として扱い、形式に合わなければ要求1と同じ `400` とする。
- 理由: 対象Operationの全routeが共通の入力検証でheaderを扱うため、codeと文字種が本文で決まらないと、routeごと・Clientごとに解釈が分かれる。headerの値の検証はJSONの構文ではなくfield validationに当たる。制御文字とDELを除くことで、HTTP実装・proxy・log処理によって扱いが変わりうる文字を入力の段階で拒否する。正規化をしないのは、key digest（`API-IDM-005`）と同じ値を検証するためである。複数指定を連結した値のまま扱うのは、どの値を使うかを実装ごとに変えないためである。
- 変更しない場合の影響: 欠落・不正のcodeと文字種が実装の判断で決まり、`SPEC-170` §26の「transport `Idempotency-Key` contract」の期待値を本文から導けない。Web（非mockのAPI client）がerrorの表示と再送の判断を決められない。
- 影響を受ける可能性がある仕様書: SPEC-170（§26・§28。本文の変更は不要。期待値は本書 `API-IDM-011` から導き、Test Case IDとmanifestは実装のWork Planが割り当てる）、SPEC-140（`SEC-ERR-002`。`details: null` で整合し変更不要）、SPEC-150（`REL-RTY-007` / `REL-RTY-012` の同じkeyでの再送。変更不要）、SPEC-160（§11。変更不要）、SPEC-120（§36.1。`API-ADM-EML-004/005` は `API-IDM-003` と同じく対象Operationに含まれ、変更不要）、SPEC-190（`DEV-API-007`。対象Operationの集合が本書で一意になり、変更不要）

### UCR-110-012 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.9.0）で §18 の対象一覧と §43 `API-ADM-KRK-007` へ反映した（プロジェクト所有者の決定、2026-11-20。`SPEC-000` §8）。`API-IDM-003` は §18 の対象一覧を参照するため、本文を変えずに記録の対象となる。§48.5 は変更していない。新しいerror code・state・Capability・Operationは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §18（対象一覧）、§18.1 `API-IDM-003`、§43 `API-ADM-KRK-007`、§48.5（共通条件とRunbook表）。
- 現在の仕様（改訂前）: §48.5 は「本節に列挙したoperation-specific command」の共通条件として `Idempotency-Key` requiredを定め、Runbook表に `API-ADM-KRK-007`（`SPEC-150` §51、本書§43で定義）を含めていた。一方、§18 の対象一覧と `API-IDM-003`（記録の対象）にはReservation cancellationがなく、§43 の本文は `Idempotency: existing cancellation result reuse` だけでheaderに触れていなかった。同じ表の `API-ADM-TQR-001`、`API-ADM-GDS-005` は §18 の対象一覧にある。
- 要求する変更: §18 の対象一覧に「reservation cancellation（`API-ADM-KRK-007`）」を追加する（`API-IDM-003` により記録の対象にもなる）。検討した別案（§48.5 の `Idempotency-Key` requiredの適用範囲を絞り、KRK-007 には §43 の契約を適用する）は採らなかった。
- 理由: §48.5 が既にrequiredと定めており、§18 をその厳しい側へ揃えるので既存の規則を緩めない。Domain single-useなgoods handoff completionも §18 にあり、同じ扱いになる。Web AdminはAdministrator mutationと同じくkeyを常に送れ、`SPEC-150` `REL-ADM-002` と `SPEC-130` §55 の運用規則にそのまま乗る。記録の保存は `SPEC-100` §43.1 の一般規則（`DB-IDM-002`）で決まり、replayは §43 の既存の取消結果の再利用に従う（`API-IDM-007`）。
- 変更しない場合の影響: `API-ADM-KRK-007` でheaderを必須にするか、記録を作るかが実装の判断になり、`SPEC-190` `DEV-API-007`（対象Operationだけで受理）を実装できない。
- 範囲外として残す事項: §43 は `API-ADM-KRK-007` の初回とreplayのHTTP status・response bodyを定めていない。このため `API-IDM-007`「そのOperationが定めるreplay用のHTTP status」が本文から決まらない。本UCRでは扱わず、`API-ADM-KRK-007` のrouteを実装する前に、後続のUCRで §43 に定める必要がある。
- 影響を受ける可能性がある仕様書: SPEC-100（§43.1・§48。`operation_id` の列挙・CHECKがなく、変更不要）、SPEC-130（§27・§55。変更不要）、SPEC-150（§45・§51・`REL-ADM-002`。変更不要）、SPEC-170（§27.1・§28.1。変更不要）

### UCR-030-001 — INCORPORATED

`SPEC-030` が記録したDisplay nameのwell-formed要件（`UCR-030-001`、`SPEC-030` §28）のうち、本書が所有する部分を本改訂（v2.7.0）で `API-AUTH-004` に反映した。well-formedでない値（lone surrogateを含む値）は既存の `400 VALIDATION_FAILED` とし、U+FFFDへの置き換えや除去で補正して保存しない。新しいerror code・state・Capability・Operationは追加していない。不正なUTF-8 byte列を含むJSON bodyの扱い（§21 `MALFORMED_REQUEST` の適用範囲）は本UCRの範囲外である。

### UCR-180-002 — INCORPORATED

`SPEC-180` が起票した一覧cursorの署名鍵の契約（`UCR-180-002`、`SPEC-180` §81）のうち、本書が所有する部分を本改訂（v2.11.0）で反映した。現在の契約は本文を正とする。

- §12: `API-QRY-005` を追加した。cursorは `SPEC-180` §28.3 の鍵によるHMAC-SHA-256で署名し、鍵versionを含め、少なくともOperation ID・sort mode・filterの値に結び付け、`limit` には結び付けない。形式・長さ・署名・鍵versionの不一致は既存の `400 VALIDATION_FAILED`（`details: null`）とし、先頭pageを返さない。旧versionのcursorは受け付けない。
- §48.3: 共通の段落から `API-QRY-005` を参照した。
- §61: Acceptance 48 を追加した。

新しいerror code・state・Capability・Operationは追加していない。

### UCR-100-004 — INCORPORATED

`SPEC-100` が記録したProfile relation不整合のConsistency Review（`UCR-100-004`、`SPEC-100` §70）のうち、本書が所有する部分を本改訂（v2.12.0）で反映した。現在の契約は本文を正とする。

- §25 `API-AUTH-003`: Profile再selectが0件のとき、0件を観測したtransactionではProfileを作らず、`SPEC-150` `REL-AUTH-009` のCaseを同じtransactionでcommitした後に `409 CONSISTENCY_REVIEW_REQUIRED`（`details: null`）を返す。応答に `case_ref`・reason code・Auth Subjectを含めない。retry可能なDB失敗は `SPEC-150` `REL-AUTH-009` に従って再評価し、budgetを使い切れば既存の `503 DATABASE_TEMPORARY_FAILURE` とする。
- §48.5 `API-ADM-REC-007`: reason `AUTH_PROFILE_RELATION_INCONSISTENT` の収束条件を `SPEC-150` `REL-REC-017` とした。Body・Response・Errorsは変えていない。
- §49: Caseの `auth_subject` と `dedupe_key` をAdministratorの応答にも返さないことを明記した。
- §61: Acceptance 49 を追加した。

新しいerror code・state・Capability・Operationは追加していない。

### UCR-110-013 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.13.0）で §26（失敗の規定、`API-PUB-012` の「当該Event」と検証障害）、§26.1、§61 Acceptance 50へ反映した（プロジェクト所有者の決定、2026-11-21。`SPEC-000` §8）。新しいerror code・state・Capability・Operation・DB列は追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §26、§26.1（新設）、§61。§12、§27、`API-PUR-ELG-001` の本文は変更しない。
- 現在の仕様（改訂前）: §26 は `API-PUB-012` についてだけ、full path、Query（空のstrict object）、Response data、順序、0件、障害（503）を定めていた。`API-PUB-001`〜`005` は表の「主なResponse」に「Event公開情報」「`PUBLISHED` FAQ」「Published list」「Published detail」「Entry sale data」とあるだけで、応答field、Query、順序、Eventが0件・2件以上のときの応答、Announcement一覧の要約、Entry Ticket Offeringの公開範囲と販売状態の表し方を定めていなかった。`API-PUB-012` の「DB／検証障害は503」はerror codeを定めず、§26末尾の「availability query failureは `503 TEMPORARY_UNAVAILABLE`」は、§51のDB一時障害（`DATABASE_TEMPORARY_FAILURE`）との関係を定めていなかった。
- 要求する変更: §26.1 に共通規則（`API-PUB-READ-001`〜`006`: 空のstrict query、Eventの件数、`PUBLISHED` のserver-side条件、未設定値の `null`、順序、失敗のcode）と、`API-PUB-001`〜`005` の入力・応答・Not foundを定める。Announcement一覧は `body` を含めず、server-sideで作る `excerpt`（空白を正規化した本文の先頭最大100 code points、省略記号なし）と `excerpt_truncated` を返す。Entry Ticket Offeringは当該Eventの全件を返し、販売状態を §27 と同じ `availability` + `unavailable_reason`（`API-PUR-ELG-001` のreason語彙と順序のうち本人条件を除く4つ）で表し、Entryの購入Operationがroute registryにないreleaseでは `UCR-110-004` と同じく `SALES_STOPPED` とする。§26末尾と `API-PUB-012` の失敗を、DB障害 `503 DATABASE_TEMPORARY_FAILURE`、schemaを満たさない行 `503 TEMPORARY_UNAVAILABLE` に揃える。
- 検討した別案: Announcement一覧に `body` 全文を含める案、要約を返さず `SPEC-050` §11.2 を直す案（所有者は server-side の excerpt を選んだ）。Eventが0件のとき `200` で `data: null` を返す案（§19の `data` をnullableにする変更になる）、2件以上を `409 CONSISTENCY_REVIEW_REQUIRED` にする案（Caseの起票先とreasonが未定義）。schemaを満たさない行をWHEREで除外する案（`PUBLISHED` の行が黙って消える）。Entryの残数を返す案（公開設定が仕様にない）。
- 理由: 応答の形がないと、実装は §16 / `SPEC-190` `DEV-API-003` のZod応答schemaを仕様なしに決めることになり、Web（公開Page）が接続先の形を決められない。Eventの件数と販売状態の扱いを誤ると、未公開・存在しない情報を推測で出す（`BR-EVT-001`、`FR-PUB-010`）。応答fieldはDB列（`SPEC-100` §13・§15.1）とAdmin read応答から管理専用の列を除いたものであり、§55の範囲に収まる。
- 変更しない場合の影響: `API-PUB-001`〜`005` を実装・試験できない（期待値を仕様から導けない）。実装が独自にfieldと状態語彙を決めて仕様と乖離する。
- 影響を受ける可能性がある仕様書: SPEC-170（§27.2 に `TST-API-009` を同じ改訂で追加）、SPEC-050（§11.2 の「本文冒頭の要約」は `excerpt` で満たし、本文の変更は不要）、SPEC-200（`ACC-BIZ-010` は変更不要）、SPEC-030（§7.6。変更不要）、SPEC-100（§13.3 の `published_at` のCHECKは本UCRの範囲外。変更不要）、SPEC-140（変更不要）

### UCR-110-014 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.14.0）で案Aを §9 と §61 Acceptance 51へ反映し、`z.string().uuid()` を使っていた §28 の `offering_ref` と §48.3 のPublic Reference bound（18箇所）を §9 のrequest用schema（`publicRefInput`）へ改めた。Pull Request #89 のレビューを受けて、§12 `API-QRY-005` にcursorに含めるPublic Referenceの形式を明記した（プロジェクト所有者の決定、2026-11-22。`SPEC-000` §8）。§17、§18、§26.1、`SPEC-140` `SEC-ABU-015` の本文は変更していない。`SPEC-170` `TC-API-009-001` の記述には、§9 のcanonical UUIDでないref（nil・maxを含む）が照会前に `400 VALIDATION_FAILED` になることを明記した（`SPEC-170` v2.9.2。意味を変えない明確化のためPATCH）。新しいerror code・state・Capability・Operation・DB列は追加していない。取り込み前の実装のうち、`packages/api-contract` の `lowerCaseUuidSchema` とPull Request #85 の `API-PUB-004` のpathは案Aの挙動であり、変更を要しない。`apps/api/src/api/pagination.ts` のcursor内の参照の検証（`PUBLIC_REF`。小文字16進の8-4-4-4-12だけを確かめ、nil・maxや範囲外のversion桁・variant桁を通す）は §12 に揃える必要がある。取り込み時点でcursorを使うrouteはなく、別の実装のPull Requestで直す。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §9（Public Reference wire format）。§17（`request_id`）、§26.1 `API-PUB-004`、`SPEC-140` `SEC-ABU-015` の本文は、案Aでは変更しない。
- 現在の仕様（改訂前）: §9 は「Public Referenceはlowercase canonical UUID stringとして返す」とし、Zodの例に `z.string().uuid()` を挙げる。本書でcanonical UUIDを定義するのは §17 だけであり（`UCR-110-006` で追加）、16進数字の小文字36文字（8-4-4-4-12）、version桁 `1`〜`8`、variant桁 `8`／`9`／`a`／`b` とし、nil UUIDとmax UUIDを含まず、大文字を含む値を正規化しない。一方、Zod 4（このrepositoryのv4.6.7で確認）の `z.string().uuid()`（`z.uuid()` と同じ）は、小文字のnil UUID・max UUIDを受け付け、大文字を含むUUIDも受け付ける（大文字のmax UUIDは拒否する）。このため §9 の文（lowercase canonical）とZodの例は、nil・maxと大文字の両方で受け付ける値が異なる。requestのPublic Referenceの大文字・小文字については、§9 は定めず、`SPEC-140` `SEC-ABU-015` が「requestのUUIDは大文字・小文字の表記を受け付け、検証後にlowercase canonical形式へ正規化する」とし、§26.1 `API-PUB-004` が「大文字を含むUUIDは小文字のcanonical形式へ正規化して照会し、UUIDでない値は `400`」とする。nil UUID・max UUIDが「UUIDでない値」（`400`）か、存在しない参照（`404`）かは、§9 の文と例のどちらを取るかで分かれる。
- 要求する変更: 次のどちらかを §9 に明記する（所有者は案Aを選んだ）。
  1. 案A（推奨、採用）: §9 の「canonical UUID」を §17 の定義に揃え、Zodの例を改める。
     - Public Referenceの形式は §17 のcanonical UUIDとする。応答・RPC outputのPublic Referenceは常にこの形式で返す。
     - requestのPublic Reference（path、query、JSON body）は、ASCII英字 `A`〜`F` の大文字・小文字を区別せずに受け付ける。小文字へ正規化した値がcanonical UUIDであれば、以降の照会・重複判定・counter key（`SEC-ABU-015`）・request digest（§18）には正規化した値を使う。canonical UUIDでない値（nil UUID、max UUID、範囲外のversion桁・variant桁、長さ・区切りの違い、前後の空白・括弧・URN prefixを含む値）は、各Operationが定める `400 VALIDATION_FAILED` とし、存在確認をしない。§17 の「大文字を含む値は正規化しない」は `X-Request-Id` の規則として残し、Public Referenceへ適用しない。
     - Zodの例を、`z.string().uuid()` から §17 の正規表現（`/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`）による検証に改め、requestでは小文字化した後に同じ検証をすることを示す。`z.string().uuid()` / `z.uuid()` を使わない理由（nil・maxと大文字を受け付ける）を併記する。
  2. 案B: §9 のPublic Referenceの形式を `z.string().uuid()` の受理範囲（小文字で、version桁 `1`〜`8` とvariant桁 `8`／`9`／`a`／`b`、またはnil UUID・max UUID）とし、nil UUID・max UUIDを有効なPublic Referenceとする。requestは英字を小文字へ正規化した後にこの範囲で検証する。§17 の `request_id` の定義は変えないため、本書にcanonical UUIDとPublic Referenceの2つの形式が並び、§9 の「canonical」の語を改める必要がある。
- 各案の影響:
  - 案A — 仕様: §9 の文とZodの例を改め、同じ例を使う §28・§48.3 のZod schemaを §9 のrequest用schemaへ揃え、§12 `API-QRY-005` にcursor内のPublic Referenceの形式を明記する。§17、§18、§26.1、`SEC-ABU-015`、`SPEC-100` §7.2、`SPEC-170` `TST-DAT-005` は変更しない。SemVerはMINOR（受け付ける値を例より狭める明確化。`UCR-030-001`、`UCR-180-004` の前例と同じ）。実装: `apps/api/src/api/pagination.ts` のcursor内の参照の検証を §12 に揃える（cursorを使うrouteはまだない）。それ以外は変更しない。テスト: nil・maxの拒否を検証する既存のcase（`TC-DEV-API-003-001` の `request_id`・`profile_ref`、`TC-DEV-API-003-002` の `request_id`・`target_ref`、`TC-API-007-003` の `profile_ref`）はそのまま成り立つ。Pull Request #85 の公開readでは、`TC-API-009-002` が応答のrefについて大文字だけを検証し、nil・maxを検証していない。pathのnil・maxは、本UCRの決定後にPull Request #85（commit 7235fc7）で `TC-API-006-103`（path schema）と `TC-API-009-001`（HTTP。照会前の `400 VALIDATION_FAILED`）へ追加した。API応答: 変わらない。DB: 変わらない。`public_ref` は `gen_random_uuid()`（version 4）で生成され、nil・maxは作られない。手作業などでnil・maxが保存された行はAPIから参照できず、応答の検証で既存の失敗（公開readは `API-PUB-READ-006` の `503 TEMPORARY_UNAVAILABLE`、本人Profileは `500 INTERNAL_ERROR`）になる。DBのCHECK制約は追加しない。
  - 案B — 仕様: §9 を書き換え、canonical UUID（§17）と別のPublic Referenceの形式を定める。「lowercase canonical形式」を使う `SEC-ABU-015`、§18 のrequest digest、`SPEC-160` の `business_cause_ref`、`SPEC-170` `TST-DAT-005` を、どちらの形式を指すか読み直して改める必要がある。実装: `lowerCaseUuidSchema` は `request_id` とPublic Reference（`profile_ref`、`target_ref`、公開readの各ref）を兼ねているため、Public Reference用のschemaを分け、`packages/application` の `lowerUuid`、Pull Request #85 の `announcementRefParamSchema` も改める。テスト: 上記3 caseのPublic Referenceの部分を、nil・maxの受理へ書き換える（`request_id` の部分は残す）。API応答: nil・maxのpathが `400` から存在確認の結果（通常は `404 RESOURCE_NOT_FOUND`）になり、応答のnil・maxを有効な値として返す。DB: 変わらない（通常の運用ではnil・maxの行は作られないため、参照できる行は実質的に増えない）。
- 理由（案Aを推奨する）: §9 自身が「canonical UUID」と書き、本書で唯一の定義が §17 にあるため、同じ語に2つの意味を持たせない（`SPEC-000` §9.3 のCanonical Termの維持）。Zodの例は §9 の「lowercase」とも食い違う（大文字を受け付ける）ので、例をそのまま規範にする案Bも §9 の文の修正を避けられない。nil UUIDはRFC 9562で「値がない」ことを表す特別な値であり、本書は値がないことを `null` で表す（§8）ため、参照として受け付ける利点がない。DBはversion 4だけを生成するので、案Aで拒否しても正常な行には影響しない。案Aは現行の実装・テスト・`SEC-ABU-015`・`API-PUB-004` と一致し、変更は §9 の記述だけで済む。
- 変更しない場合の影響: 実装者が §9 の例に従うとnil・maxと大文字の応答を受け付け、§17 の定義に従うと拒否するため、Operationごとに受け付ける値と `400` / `404` の境界が分かれる。Pull Request #85 のレビューのように、同じ指摘が実装のたびに繰り返される。
- 影響を受ける可能性がある仕様書: SPEC-140（`SEC-ABU-015`。案Aでは変更不要）、SPEC-170（`TST-DAT-005` は変更不要。`TC-API-009-001` の記述へnil・maxの `400` を明記）、SPEC-100（§7.2。変更不要）、SPEC-160（`business_cause_ref`。案Aでは変更不要）、SPEC-050（§5.2。形式を `SPEC-110` に委ねており変更不要）

### UCR-110-015 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.15.0）で §26（表の「主なResponse」とTrace）、§26.1 の冒頭（Goodsは §26.2 が定めることの参照）、§26.2（新設。`API-PUB-GDS-001`〜`004`、`API-PUB-010`・`011`）、§61 Acceptance 52へ反映した（プロジェクト所有者の決定、2026-11-25。`SPEC-000` §8）。新しいerror code・state・Capability・Operation・DB列は追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §26、§26.1 の冒頭、§26.2（新設）、§61。§26.1 の各Rule、§27、`API-PUR-ELG-001` の本文は変更しない。
- 現在の仕様（改訂前）: §26 は `API-PUB-010` を「Goods list」、`API-PUB-011` を「Goods detail」とするだけで、§26.1 はGoodsの応答を対象外としていた。応答field、Query、Pathの検証、順序、Eventが0件・2件以上のときの応答、公開の範囲（GoodsはPublication Stateを持たない）、販売状態の表し方、Not found、Goods Inventory行の欠落（`SPEC-100` `DB-GDS-001` の違反）の扱い、失敗のcodeが定まっていなかった。
- 要求する変更: §26.2 を新設し、§26.1 の共通規則（`API-PUB-READ-001`・`002`・`004`・`006`）を `API-PUB-010`・`011` へ適用する。GoodsはPublication Stateを持たないため当該Eventの全件を公開対象とし、`SUSPENDED`・販売期間外・在庫0も販売状態で表す。一覧の各itemと詳細を同じ形とし、`description` は一覧でも短縮しない。販売状態は `API-PUB-005` と同じ判定時刻・判定順・reason語彙とし、Goodsの購入Operation（`API-PUR-GDS-001`、`API-PUR-CART-001`）がroute registryにないreleaseでは、販売期間外の理由（`SALES_NOT_STARTED`・`SALES_CLOSED`）が先に当てはまる場合を除き `SALES_STOPPED`（`UCR-110-004`）とする。順序は `created_at ASC, public_ref ASC`、cursorとlimitは持たない。詳細のPathは §9 の `publicRefInput` で検証し、存在しない・当該EventにないGoodsは `404`。Goods Inventory行の欠落は推測・除外せず `503 TEMPORARY_UNAVAILABLE` とする。
- 検討した別案: `app.goods` に公開状態の列を足す案（DB列の追加になり、`SPEC-100`・管理API・Auditへ波及する）。販売期間外や `SUSPENDED` のGoodsを一覧から除く案（`SPEC-050` §14.1 の「販売期間外、販売停止、売り切れを区別する」と、`UCR-RELSCOPE-001` の「販売停止の状態で表示する」に反する）。一覧で説明の代わりにserver-sideの要約（`API-PUB-003` の `excerpt` と同じ規則）を返す案（Goodsの説明は一覧の表示に足りる長さを前提とし、`API-PUB-005` と同じく全文を返して短縮をWebに任せた）。順序を `sales_starts_at ASC` とする案、一覧に署名付きcursor（§12 `API-QRY-005`）を付ける案（§26.1 の公開一覧はcursorを持たず、Goodsの件数は少ない）。Goods Inventory行の欠落を `500 INTERNAL_ERROR` とする案。残数を返す案（公開設定が仕様にない）。
- 理由: 応答の形がないと、実装は §16 / `SPEC-190` `DEV-API-003` のZod応答schemaを仕様なしに決めることになり、Web（`PG-GDS-001`・`002`）が接続先の形を決められない。応答fieldはDB列（`SPEC-100` §15.3・§38）から管理専用の列とcounterを除いたものであり、§55の範囲に収まる。`API-PUB-005` と同じ語彙・判定順にすることで、WebはEntryとGoodsの販売状態を同じ規則で表示でき、`API-PUR-ELG-001` とも矛盾しない。Inventory行の欠落を `503 TEMPORARY_UNAVAILABLE` とするのは、在庫を推測して「購入可能」「売り切れ」のどちらかを表示しないため（`SPEC-050` §14.2 の「取得Failure」）である。
- 変更しない場合の影響: `API-PUB-010`・`011` を実装・試験できない（期待値を仕様から導けない）。`UCR-RELSCOPE-001` の「Goodsを販売停止の状態で表示する」（`SPEC-200` §48）の根拠になるAPIの契約がない。
- 影響を受ける可能性がある仕様書: SPEC-170（§27.2 に `TST-API-010` を同じ改訂で追加）、SPEC-050（§14.1 の「公開説明の短縮表示」はWebの表示で満たし、本文の変更は不要）、SPEC-200（`ACC-BIZ-010` の範囲。変更不要）、SPEC-030（§7.6・§10.4。変更不要）、SPEC-100（§15.3・§38。変更不要）、SPEC-140（変更不要）、SPEC-180（`INF-SEED-006`。対象の追加は `UCR-180-007` が扱い、本UCRは変更しない）

### UCR-110-016 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.16.0）で `API-PUR-ENTRY-001` のZodとConflict、§61 Acceptance 53へ反映した（プロジェクト所有者の決定、2026-11-29。`SPEC-000` §8）。`SPEC-140` `SEC-ABU-029`「購入開始の事前確認」(2) の1文を同じ変更で改めた（`SPEC-140` v2.6.0）。新しいerror code・reason・state・Capability・Operation・DB列は追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 `API-PUR-ENTRY-001`（Zod、Conflict）、§61。SPEC-140 `SEC-ABU-029`（購入開始の事前確認 (2)）。`API-PUR-CART-001`、`API-PUR-ELG-001`、§18、§18.1、§21、§24.1 の本文は変更しない。
- 現在の仕様（改訂前）: `API-PUR-ENTRY-001` は「sold out / limit / sales periodは409/410」とだけ定めていた。`API-PUR-ELG-001` のreasonのうち `NOT_PUBLIC_OR_NOT_FOUND`、`SALES_NOT_STARTED`、`SALES_STOPPED`、`INSUFFICIENT_QUANTITY` のHTTP statusとerror code、複数のreasonが当たるときの選び方、`details` の内容が定まっていなかった。`SPEC-140` `SEC-ABU-029` (2) は、購入開始operationのTransactionが「権威的な `409 STATE_CONFLICT`（`item_failures`）を返す」と書いていたが、`item_failures` を定めるのは `API-PUR-CART-001` だけである。また、`quantity` のZodは `int().min(1)` だけで上限がなく、DBの整数の上限（`SPEC-100` のinteger列の `2147483647`）を超える数量がtransaction Aへ届きえた。
- 要求する変更: `API-PUR-ENTRY-001` の不成立を、replay・`409 IDEMPOTENCY_KEY_REUSED`・既存Orderへの収束に当たらない場合に、transaction Aの判定のreasonsの先頭（`API-PUR-ELG-001` の列挙順）で1つのcodeへ対応させ、`details` を `null` とする（対応は本文のとおり）。`quantity` のZodを `API-PUR-CART-001` と同じ `1〜2147483647` とし、範囲外を `400 VALIDATION_FAILED` とする。`SEC-ABU-029` (2) の当該文を、Transactionが各Operationの定める権威的な不成立の応答を返すことに改める。
- 範囲外として残す事項: `API-PUR-GDS-001` の不成立の応答は定めていない（routeをmountする前に後続のUCRで定める）。`API-PUR-KRK-001` は本文の「Concurrency loser」のとおりで変更しない。§50の `23505` のうち「known capacity/active unique loserは409」が `API-PUR-ENTRY-001` でどのcodeに当たるかは定めていない（Profile・Offeringのlockで直列化されるため、通常の競合はtransaction Aの判定で不成立になる）。
- 検討した別案: (1) `API-PUR-CART-001` と同じ `409 STATE_CONFLICT` と `details.item_failures`（1件）で返す案。応答の形はそろうが、`API-PUR-CART-001` のCompatibility（`API-PUR-ENTRY-001` の既存のエラーの意味を維持する）と、Conflictの「409/410」、§21の `SOLD_OUT`（Entry capacity不足）・`PURCHASE_LIMIT_EXCEEDED`・`BUSINESS_OPPORTUNITY_EXPIRED` の意味を捨てることになるため採らなかった。(2) Zodの上限を置かず、`2147483647` を超える数量をtransaction Aを開始せず事前確認の判定から返す案。§24.1 と `SEC-ABU-029` の「購入不可ならTransactionへ進む」に例外が要り、replay記録を照会しないため同じkeyの別内容が数量によって `409 IDEMPOTENCY_KEY_REUSED` にならない場合が生じるので採らなかった。
- 理由: PR-L1-2dが `API-PUR-ENTRY-001` をmountする。不成立の応答が決まらないと、Clientが処理を分けられず、testの期待値も仕様から導けない（`SPEC-190` `DEV-AI-002`）。`NOT_PUBLIC_OR_NOT_FOUND` を `404 RESOURCE_NOT_FOUND`（§21）とするのは、`API-PUR-ELG-001` と `SEC-ABU-029` (3) が非公開と不存在を区別せず、非公開情報を返さないためである。販売開始前と販売停止は、時間の経過や販売の再開で購入可能になりうるcurrent stateの不一致であり、機会の失効（`410`）ではないため `409 STATE_CONFLICT` とする。数量不足は、Entry capacityが要求数に足りないことであり §21の `SOLD_OUT` の意味に当たる。`quantity` の上限は入力の形の検証であり、購入上限（Domain setting）の評価を置き換えない。
- 変更しない場合の影響: 4つのreasonの応答を実装が推測で決めることになる。`SEC-ABU-029` (2) と `API-PUR-ENTRY-001` の字義が食い違ったままになる。DBの上限を超える数量がrepositoryの入力の欠陥（500）になりうる。
- 影響を受ける可能性がある仕様書: SPEC-140（`SEC-ABU-029`。同じ変更で改めた）、SPEC-170（§27のOperation catalog、`TST-API-004`、`TST-RLM-004`。いずれも本文の変更は不要で、Test Case IDは実装のWork Planが割り当てる。`TST-RLM-004` の「Transactionが権威的な `409`（`item_failures`）を返す」はcartの場面の記述であり、そのまま正しい）、SPEC-050（Cart画面は `API-PUR-CART-001` を使うため影響なし）、SPEC-200（`ACC-BIZ-027` の範囲。変更不要）。

### UCR-110-017 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.17.0）で §21（`DATABASE_TEMPORARY_FAILURE` の意味）、§50、§51、§61 Acceptance 54へ反映した（プロジェクト所有者の決定、2026-11-30。`SPEC-000` §8）。Pull Request #120 のレビューを受けて、`COMMIT` への `57014` をcommitの成否不明とし、部分障害の定め（§31）とWebhookの結果の表（§32.2）を優先し、Clientの再試行を既存の §13 に委ねる形に改めた（同日、プロジェクト所有者の決定）。続く再レビューを受けて、§51 の再判定の記述を、記録を作るOperation（`API-IDM-003` の対象）と、Check-inなど記録を作らないOperation（§52 の既存の照合契約）に分けて明確にした（既存の `API-IDM-003`・`SPEC-150` `REL-RTY-013` に合わせた明確化で、振る舞いは変えない）。retryabilityの分類は `SPEC-150` の範囲（§65）なので、`SPEC-150` §9 と `REL-DB-010` を同じ変更で改めた（`SPEC-150` v2.5.0）。新しいerror code・state・Capability・Operation・DB列・retry policyは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §21、§50、§51（`57014` の位置付けと、Client retry時の再判定の対象Operation）、§61。SPEC-150 §9（normal DB statementの行）、`REL-DB-010`、Acceptance 55。`REL-DB-001`、§11、§13、§15、§31、§32.2、`API-PUR-ELG-001` の本文は変更しない。
- 現在の仕様（改訂前）: §50 は `40001`・`40P01`・`55P03`・`23505`・`23514`・`23503`・`23P01` の扱いを定め、SQLSTATE `57014`（`query_canceled`。statement timeoutとcancel request）を挙げていなかった。§51 は接続の失敗・timeout等で「commitの成否が不明な場合」を `503 DATABASE_TEMPORARY_FAILURE` としていたが、serverが `57014` を返した場合がこれに当たるかを定めていなかった。`SPEC-150` §9 は「normal DB statement 5秒」の超過を「transaction rollback、retryableか分類」とし、`REL-DB-010` は「query plan / overload / dependency failureとして上位へ返す」とだけ定め、分類とHTTPの応答を定めていなかった。このため実装の扱いがOperationごとに分かれていた。`API-PUR-ELG-001`（Pull Request #109）と `API-PUR-ENTRY-001` の事前確認（Pull Request #119）は、プロジェクト所有者の決定（2026-11-29）で `503 DATABASE_TEMPORARY_FAILURE` とした。一方、`apps/api/src/api/respond.ts` の `errorFromException` は `57014` を `500 INTERNAL_ERROR` とし、`packages/db/src/errors.ts` の `isDatabaseTemporaryFailure` は `statement_timeout` を含めないため、transactionの中の `57014`（例: Pull Request #107 のEntry購入のrepository）も `500` になっていた。また `packages/db/src/transaction.ts` は、`COMMIT` への `57014` をcommitの不成立として扱っていた。transaction全体のdeadline（8秒）の超過はすでに `503` であり、1つの文の5秒の超過だけが `500` になる不整合があった。
- 要求する変更: `57014` を、読取りのOperationとtransactionの中のどちらでも、Operationを完了できない場合は `503 DATABASE_TEMPORARY_FAILURE`（retryable）とする。Honoは自動retryしない（`REL-DB-001` の対象に加えない）。明示的なtransactionで `COMMIT` より前の文が `57014` で失敗した場合は、当該transactionは未commitであり、`ROLLBACK` して書込み（replay記録を含む）を残さない（`SPEC-150` §8 の `TEMPORARY_FAILURE`）。`COMMIT`（または書込みを含み暗黙のtransactionでcommitされる文）への `57014` は、commitの成否が不明な場合（§51、`SPEC-150` `REL-DB-006` の `UNKNOWN_RESULT`）とする。§51 の再判定は、記録を作るOperationでは同じ `Idempotency-Key` と記録で行い、Check-inなど記録を作らないOperationでは §52 の既存の照合契約（Check-inはTicket `USED` と既存のCheck-inによる `ALREADY_USED`）で行う。Operationが部分障害の応答を定める場合（§31 `API-ORD-003` の `notification_summary: null`）と、Provider向けの結果の表を持つWebhook route（§32.2）は、その定めを優先する。Clientの再試行は他の `503 DATABASE_TEMPORARY_FAILURE` と同じく `SPEC-150` §13 に従い、`57014` だけの再送規則を設けない。statement timeoutとcancel requestは同じSQLSTATEであり、区別しない。
- 範囲外として残す事項: background処理（Email worker、reconciliation、初期データの投入など）で `57014` を受けた場合の扱いは、`SPEC-150` の各節（§9 のAdmin / reconciliation readの「item failure」、§11 のreschedule）のとおりで変更しない。statement timeoutの値（5秒・10秒）、`SPEC-160` の観測項目（statement timeoutはlock timeout・retry枯渇と別に数える）、明示的な `503` を受けたmutationの再送の規則（`SPEC-150` §13）は変更しない。
- 検討した別案: (1) 読取りもtransactionの中も `500 INTERNAL_ERROR` とする案。statement timeoutをquery planの欠陥とみなす考え方だが、一時的な過負荷でも利用者に恒久的な失敗を示し、ELGと事前確認の所有者決定（503）を例外として残すか取り消す必要があるため採らなかった。(2) 読取りは `503`、transactionの中は `500` とする案。`COMMIT` より前の文の `57014` は未commitが確定し、`COMMIT` への `57014` も同じkeyとBusiness Causeの照合で既存の結果へ収束する（§51）ため、retryを止める理由がない。8秒のdeadline超過（`503`）とも食い違うため採らなかった。(3) `57014` を `REL-DB-001` に加え、Honoが自動でtransactionをretryする案。過負荷やquery planが原因の場合に同じ文を繰り返して負荷を増やし、`REL-DB-010` の「同じstatementを無制限にretryしない」と §12 のretry storm防止に反するため採らなかった。(4) 新しいerror code（statement timeout専用）を足す案。Clientの処理は `DATABASE_TEMPORARY_FAILURE` と同じであり、DB内部の原因をClientへ区別して返す必要がないため採らなかった。(5) `COMMIT` への `57014` も未commitとする案（初版の案）。PostgreSQLは、commitの完了後に保留中のcancelを処理して `57014` を返すことがあり（実行時間のlog出力の中でinterruptを処理する場合など）、未commitと断定すると、commit済みの業務更新とreplay記録があるのに新しいBusiness Causeを作りうるため採らなかった。(6) §32.2 に「`57014` による `FAILED_RETRYABLE` は `503`」の例外を設ける案。Webhookの応答が原因ごとに分かれ、Stripeは `500` でも `503` でも再送するので利点がないため採らなかった。(7) `57014` の `503` を受けたmutationに1回の自動再送を許す案。他のDBの `503` と規則が分かれ、`REL-RTY-007`（`retryable=true` だけを根拠に自動再送しない）と食い違うため採らなかった。
- 理由: `57014` は、server側で文がcancelされた（statement timeout、またはcancel request）ことを表し、その時点でDBの判定は得られていない。§51 の「DB outageを『sold out』『unknown token』『empty list』に変換しない」と、`API-PUR-ELG-001` の「DB・認証依存の判定不能は既存503」に合う。`COMMIT` より前の文がcancelされた場合、明示的なtransactionは中止され、commitされない。一方、`COMMIT` へのerrorはcommitの前に出たとは限らないので、§51 のとおり同じ `Idempotency-Key` とDomain Business Causeで既存のcommitの有無を照合する。transaction全体のdeadline超過・pool acquisitionの超過と同じ `503` にそろうので、Clientは時間の上限による失敗を1つの規則で扱える。Honoが自動retryしないことで、原因が過負荷やquery planでも負荷を増やさない。部分障害の定めとWebhookの表は、個別の契約として先に定められたもので、共通の分類で上書きしない。
- 変更しない場合の影響: 同じ `57014` が、ELGと事前確認では `503`、それ以外の読取りとtransactionの中では `500` になり、Operationごとに応答とClientの再試行の可否が分かれる。新しいOperationの実装のたびに同じ判断が繰り返される。
- 影響を受ける可能性がある仕様書: SPEC-150（§9、`REL-DB-010`、Acceptance 55。同じ変更で改めた）、SPEC-170（`TST-DB-*` の「5秒normal `statement_timeout` contractに対するapplication mapping」と「COMMIT acknowledgement loss」の期待値に、本改訂の `503` と `COMMIT` への `57014` が加わる。本文の変更は不要で、Test Case IDは実装のWork Planが割り当てる）、SPEC-120（`EML-NTF-003` の `notification_summary` の部分障害は §31 のとおりで変更不要）、SPEC-160（`OBS-DB-003` と Acceptance 42 のとおりstatement timeoutを別に観測する。変更不要）、SPEC-190（`DEV-DB-007` の自動retryの対象は変わらない。変更不要）、SPEC-200（`ACC-DB-007` の範囲。変更不要）、SPEC-100（変更不要）。
- **残作業:** 実装は後続のPull Requestで行う。`packages/db/src/errors.ts` の `isDatabaseTemporaryFailure` に `statement_timeout` を含め（`errorFromException` とrepositoryの `unavailable` の判定が同じ述語を使う）、`packages/db/src/transaction.ts` の `commitAcknowledgementUnknown` が `COMMIT` への `57014` をcommitの成否不明（`commit_unknown`）として扱うようにし、`apps/api/src/api/routes/self-orders.ts` と `API-PUR-ENTRY-001` の事前確認にある `57014` の個別の変換を共通の分類へ寄せ、`respond.ts` のコメントを改め、`COMMIT` より前の文と `COMMIT` への `57014` の応答を検証するtestを追加する。

### UCR-030-002 — INCORPORATED

`SPEC-030` が記録した販売設定の通貨の単一化（`UCR-030-002`、`SPEC-030` §28。プロジェクト所有者の決定、2026-12-01）のうち、本書が所有する部分を本改訂（v2.18.0）で反映した。現在の契約は本文を正とする。

- `API-ADM-ENT-SALES-003`、`API-ADM-GDS-004`、`API-ADM-KRK-SALES-003`: Bodyの `currency` が当該Eventの他の販売設定のいずれの `currency` とも一致しない変更を、既存の `422 DOMAIN_RULE_VIOLATION` で拒否する。混在した状態では、既にある `currency` へ揃える変更を受け付ける。`409 STATE_CONFLICT` は、既存の使い分け（同時更新・状態の前提の不一致）のまま使わない。
- `API-PUR-CART-001`: lock後に読めたItemの `currency` が2種類以上ある場合は（存在しない参照は比べる対象に含めない）、販売条件の判定の結果にかかわらず、既存の `500 INTERNAL_ERROR` でfail closedとし、Order・Allocation・数量counterの更新・replay記録を残さない。`API-PUR-ELG-001` のreason、`409` の `item_failures` には加えない。
- §61 Acceptance 55。
- 新しいerror code・reason・state・Capability・Operation・DB列は追加していない。`API-PUR-ENTRY-001`・`API-PUR-GDS-001`・`API-PUR-ELG-001` の本文は変更しない。

### UCR-110-019 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.19.0）で §31 `API-ORD-001`・`API-ORD-003` と §61 Acceptance 56へ反映した（プロジェクト所有者の決定、2026-12-02。`SPEC-000` §8）。新しいerror code・state・Capability・Operation・DB列は追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §31（`API-ORD-001`、`API-ORD-003`）、§61。§12、`API-QRY-005`、§24、`SPEC-120` §7.2 の本文は変更しない。
- 現在の仕様（改訂前）: `API-ORD-001` はCapabilityとProfile relationのquery条件だけを定め、itemの形、query parameter、cursorと本人の結び付きを定めていなかった。`API-ORD-003` はJSONのtop-levelの項目だけを示し、`items` の要素の形、`outcome` の導き方、`receipt` と `entitlements` を埋める条件を定めていなかった。`SPEC-050` §16.2・§18.4 はKaraokeの明細にSlotの日時を、§16.4 の「もう一度購入する」はItemの参照と数量を求めていた。
- 要求する変更: 一覧のitemを `{order_ref, purpose, state, outcome, created_at, total, items: [{kind, name, quantity}]}` とし、queryを `limit` と `cursor` だけにし、cursorを本人のBusiness Profileに結び付ける。詳細は一覧のitemの `items` を `{line_no, kind, target_ref, name, quantity, unit_price, subtotal, slot}` の明細に置き換え、`notification_summary`・`receipt`・`entitlements` を加える。`outcome` の対応、`receipt`（`CONFIRMED` で支払完了済みのPayment BindingにReceipt URLがある場合だけ）と `entitlements`（`CONFIRMED` の場合だけ）の条件を本文のとおり定める。
- 範囲外として残す事項: Karaokeの購入経路は未mountであり、`slot` の値を返す実装はその経路とともに行う。Webのmockの型（一覧の `summary` 文字列）は本文の形へ合わせる（実装の作業）。
- 検討した別案: (1) 詳細の明細に `slot` を持たない案（作業計画の下書き）。Karaokeの購入経路がmountされるまでは困らないが、`SPEC-050` §16.2・§18.4 を満たさないまま残るため採らなかった。(2) Webのmockの型に合わせ、一覧でserverが要約文を作る案。表示文言の所有（`SPEC-050`、Web copy）と衝突するため採らなかった。
- 理由: PR-L1-2eが `API-ORD-001`・`API-ORD-003` をmountする。itemと明細の形が決まらないと、ClientとtestがSPECから期待値を導けない（`SPEC-190` `DEV-AI-002`）。`name` を購入時のSnapshotとすることで、販売設定の変更後も購入履歴の表示が変わらない。cursorを本人に結び付けることで、他人へ発行されたcursorを自分の一覧に使えない（新しいerror codeは足さず、§12 の署名の不一致に含める）。
- 変更しない場合の影響: 一覧・詳細の形を実装が推測で決め、`SPEC-050` の画面（Slot日時、もう一度購入する）を満たせるかが実装に依存する。
- 影響を受ける可能性がある仕様書: SPEC-050（§16.2・§16.4・§18.4 の要求を本改訂の形で満たす。変更不要）、SPEC-120（`EML-NTF-003` の `notification_summary` は変わらない。変更不要）、SPEC-060（`orders.self.read` は既存。変更不要）、SPEC-170（`TST-API-*`。本文の変更は不要で、Test Case IDは実装のWork Planが割り当てる）、SPEC-200（変更不要）。

### UCR-110-020 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.19.0）で §30 `API-ORD-002` と §61 Acceptance 57へ反映した（プロジェクト所有者の決定、2026-12-02。`SPEC-000` §8）。Pull Request #133 のレビューを受けて、状態別の判定の前に既存の記録を読んで判定する手順（§30 手順1）、Provider operationの前に記録を確定する手順（§30 手順2）を加え、Acceptance 46に記録だけを書く最小のtransactionの例外を明記し、§18.1 `API-IDM-004` と `SPEC-100` §43.1 `DB-IDM-002`・§48 にその位置を定めた（`SPEC-100` v2.8.0）。`SPEC-070` §27 に `API-ORD-002` への参照を加えた（`SPEC-070` v2.1.0）。新しいerror code・state・Capability・Operation・DB列は追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §30（`API-ORD-002`）、§18.1 `API-IDM-004`、§61。`SPEC-100` §43.1 `DB-IDM-002`・§48。`SPEC-070` §27・`PAY-FLR-002`、`SPEC-150` §21.2・§42 の本文は変更しない（`SPEC-070` §27 は参照の追加だけ）。
- 現在の仕様（改訂前）: `API-ORD-002` は、Preconditionを `PREPARED` / `AWAITING_PAYMENT`、「authoritative payment success不明時はblind cancelしない」とだけ定め、Capability、`PREPARED` でCheckout Attemptの結果が未確定の場合、Providerの照会・失効が失敗または結果不明の場合、成功Paymentがあった場合、lockの後に前提が変わった場合、他の終端Stateの場合の応答と、成功時の `data` の形を定めていなかった。
- 要求する変更: Entry・Goods・複合のOrderについて、本文の表のとおり判定する。`PREPARED` はAttemptが0件か全件 `FAILED` の場合だけProviderを呼ばずに取り消し、それ以外は `424 STRIPE_TEMPORARY_FAILURE` とする。`AWAITING_PAYMENT` は成功Paymentがなく支払可能性が終わったことをProviderで確認できた場合だけ取り消し、成功Paymentは `409 STATE_CONFLICT`、Providerの結果不明は `424` とし、`REVIEW_REQUIRED` にせず資源を解放しない。lockの後の読み直しで前提が変わっていれば `409 STATE_CONFLICT` とする。成功は初回・replayとも `200` で、`data` は `API-ORD-001` のitemの形とする。Capabilityは `orders.self.read` とする。`AWAITING_PAYMENT` のOrderでProvider operationを行う前に、記録だけを書く最小のtransactionで記録を確定し、同じkeyの別の要求と同時要求をProvider operationの前に判定・直列化する。
- 範囲外として残す事項: `KARAOKE_PURCHASE` のOrderの取消の判定と応答（§30の「Karaokeはpayment uncertaintyならSlotを販売へ戻さず`REVIEW_REQUIRED`」との関係を含む）は、Karaokeの購入経路をmountする前に後続のUCRで定める。
- 検討した別案: (1) `PREPARED` でAttemptが不明な場合を `409 STATE_CONFLICT`（retryableでない）とする案。Stripeの障害ではなく「Checkoutの作成結果がまだ分からない」状態なので字義に近いが、reconciliation（最大30分）で取り消せるようになるのに再試行しても無駄と示すことになるため採らなかった。(2) Providerの結果不明でOrderを `REVIEW_REQUIRED` にする案（`SPEC-070` §25「必要に応じ `REVIEW_REQUIRED`」）。本人の操作だけでOrderがRecoveryの対象になり、reconciliationの `REVIEW_REQUIRED` の2時間の枠に入るため採らなかった。(3) Capabilityを要せずowner relationだけで認可する案（作業計画の下書き）。同じ本人のOrderへのmutationである `API-CHK-001` が `orders.self.read` を要することとそろわないため採らなかった。(4) 記録を解放のtransactionだけで書く案（初版）。Provider operationが記録の判定より先になり、Order Aの取消に使ったkeyをOrder Bに使うと、BのActive Checkoutを失効させた後に `409 IDEMPOTENCY_KEY_REUSED` となり、Bが `AWAITING_PAYMENT` のまま支払えなくなるため、Pull Request #133 のレビューを受けて改めた。(5) Provider operationの前に記録を読むだけで判定する案。同じkeyの同時要求を直列化できないため採らなかった（読取りは手順1で、状態別の早期応答の前に別のkeyの再利用を `409 IDEMPOTENCY_KEY_REUSED` とするために使い、直列化は手順2の記録のINSERTで行う）。(6) Provider operationの間、DBのlock（advisory lockを含む）を保持して直列化する案。外部呼出しの間にDBの資源を保持しない原則（`SPEC-100` `DB-TXN-003`、`SPEC-150`）に反するため採らなかった。(7) 「取消の処理中」を表すOrderのStateを加える案。新しいStateが要り、記録の一意キーだけで目的を果たせるため採らなかった。
- 理由: PR-L1-2eが `API-ORD-002` をmountする。判定と応答が決まらないと、ClientとtestがSPECから期待値を導けない（`SPEC-190` `DEV-AI-002`）。Provider呼出しをtransactionの外で行い、lockの後に前提を読み直すことで、`SPEC-070` `PAY-FLR-002`（結果不明のまま解放しない）と §29 の外部呼出しの原則を守る。不明な場合に何も変えずretryableな応答を返せば、Customerは再試行でき、未解決のOrderは既存のreconciliationが扱う。
- 変更しない場合の影響: 結果不明の場合の扱い（解放するか、`REVIEW_REQUIRED` にするか、何を返すか）を実装が推測で決めることになり、`PAY-FLR-002` に反する実装を防げない。
- 影響を受ける可能性がある仕様書: SPEC-070（§27。参照を加えた）、SPEC-030（`UCR-030-003` のGoods Order Itemの遷移は同じ変更で反映）、SPEC-150（`REL-REC-018` のcounter不足の `409` は `UCR-150-006` で反映。§21.2・§42 は変更不要）、SPEC-060（`orders.self.read` は既存。変更不要）、SPEC-140（`SEC-ABU-029` の段階3の位置は変わらない。変更不要）、SPEC-170（`TC-API-004-003`。`UCR-030-003` とともに改めた。応答の表のTest Case IDは実装のWork Planが割り当てる）、SPEC-200（変更不要）。

### UCR-150-006 — INCORPORATED（SPEC-150起票）

- **Status:** `INCORPORATED`（本改訂 v2.19.0）。§30 `API-ORD-002` の `409 CONSISTENCY_REVIEW_REQUIRED`、§48.3.8 の `reason_category` への `ENT_OFFERING_COUNTER_INCONSISTENT` の追加、§61 Acceptance 58へ反映した。要求・理由・検討した別案は `SPEC-150` §67 `UCR-150-006` に記録した。

### UCR-070-001 — INCORPORATED（SPEC-070起票）

- **Status:** `INCORPORATED`（本改訂 v2.20.0）。§28のKaraokeのPayment eligibility、§29 `API-CHK-001` 手順9へ反映した。Pull Request #137 のレビューを受けて、Karaokeの時間条件に送った `expires_at <= hold_expires_at` を加え、続くレビューとプロジェクト所有者の決定（2026-12-06）により、`expires_at <= usage_end - 5分` とStripeの `created` >= DBの現在時刻 - 5分 に改めた（`SPEC-090` §12.3）。さらに続くレビューで、bindの後の時計のずれの変化に余裕が残らないと指摘されたため、プロジェクト所有者の決定（同日）により、`expires_at <= usage_end - 10分` に改めた。続くレビューを受けて、時計のずれの変化の前提の区間を「Sessionの作成から失効まで」とし、検証でDBの時刻を読んだ後の待機を含めた（`SPEC-090` §12.3。条件は変えていない）。続くレビューを受けて、手順9の「DBの現在時刻」を、lockの取得の後、書込みの直前に読む値（`clock_timestamp()`）と定め、transactionの開始の後の待機でPayment Deadlineを過ぎたSessionをbindしないようにした。さらに続くレビューを受けて、プロジェクト所有者の決定（同日）により、手順12でURLを返す直前に、手順9の時刻と単調時計の経過からPayment Deadlineを過ぎていないことを確かめ（単調時計は、続くレビューを受けて、DBの時刻を読むqueryの前に読むと定めた。さらに続くレビューを受けて、手順3で既存のActive CheckoutのURLを再利用する場合にも同じ確認を加え、続くレビューとプロジェクト所有者の決定（2026-12-07）により、APIのprocessの環境がマシンごとサスペンドされないことをこの確認の前提として手順12に明記した）、過ぎていれば `409 STATE_CONFLICT` とし、手順3で既存のActive CheckoutのPayment Deadlineを過ぎている場合も同じ応答とした（失効と解放は `SPEC-150` §42 の照合に任せる。新しいerror code・stateは加えていない）。要求・理由・検討した別案は `SPEC-070` §55 `UCR-070-001` に記録した。

### UCR-150-007 — INCORPORATED（SPEC-150起票）

- **Status:** `INCORPORATED`（本改訂 v2.20.0）。§29 `API-CHK-001` 手順4へ反映した。§30 `API-ORD-002` の表（`PREPARED` でAttemptが `PENDING`・`UNKNOWN` なら `424`）は変えない。Pull Request #137 のレビューを受けて、手順4にlockの順と、起点から60秒以内の `PENDING`（別の要求がProviderを呼んでいる途中）を見た要求はProviderを呼ばず既存の `424 STRIPE_TEMPORARY_FAILURE` を返すことを加えた（`API-ORD-002` が `PREPARED` の `PENDING` に返す応答と同じ。新しいerror code・stateは加えていない）。続くレビューを受けて、手順6に各callの直前の30秒の期限の確認（`SPEC-150` §21.1）を加え、期限を過ぎた元の処理が回復と並んで同じkeyで呼ばないようにした。さらに続くレビューを受けて、手順4で `UNKNOWN` のAttemptを見た要求はProviderを呼ばず `424` を返し、回復を `SPEC-150` §21.2 のscheduled reconciliationに任せることを明記した。また、60秒を過ぎた `PENDING` を `UNKNOWN` に変える要求は、その変換を最初の業務更新として記録（§18.1）を書き、同じkeyの再送をreplayとして扱うことを明記した。続くレビューを受けて、この変換で、keyに期限内の記録がない初回は記録を書き、記録のあるkeyのreplay（起点を記録して停止した元の要求と同じkeyの再送を含む）は既存の記録を保持したまま変換すると分けた（`API-IDM-006`。一意制約の競合で変換をrollbackしない）。要求・理由・検討した別案は `SPEC-150` §67 `UCR-150-007` に記録した。

### UCR-120-001 — INCORPORATED（SPEC-120起票）

- **Status:** `INCORPORATED`（`SPEC-120 v3.0.0`、本書 v2.25.0）。現在の契約は本文を正とし、本記録は経緯である。
- **内容:** Email ProviderをResendからZoho ZeptoMailに変えた（`SPEC-120` §61 `UCR-120-001`。プロジェクト所有者の決定、2026-11-17）。`API-ADM-REC-006` の照合を、同じkeyでのResendへの照会から、同じAttemptのProvider Correlation Keyによるverified webhook receiptの照合に置き換え、Send Mail APIを呼ばないことを明記した。ZeptoMailのProvider Result Lookup（Email Logs API）は、S-7の結果から使わないことにした（`SPEC-120` §28.3、G-d10。利用者の決定、2026-12-21）。route・request・response・Capability・Operation IDは変えない。Rate Limitのclass ID `resend_webhook`（§56.1）は変えない（歴史的な識別子。M-5）。版はMINORとした（`SPEC-000` §7.2。利用者の決定、2026-12-09）。PR #165 のレビュー（利用者の決定、2026-12-23）で、G-d6を変え、`API-ADM-REC-006` のpreconditionに、result `UNKNOWN` のAttemptが残る `BLOCKED` のJobを加えた（Administratorの明示的な実行だけ。`SENT` / `CLOSED` だけへ進め、Caseは変えない）。route・request・response・Capability・Operation IDは変えない。

### UCR-180-008 — INCORPORATED（SPEC-180起票）

- **Status:** `INCORPORATED`（本改訂 v2.20.1）。§31 `API-ORD-003` の `receipt` が `{ "url": ... }` になる条件に、`SPEC-140` `SEC-PAY-017` の照合を満たすことを明記した。改訂前の「`receipt.url`は取得可能な安全なStripe receipt情報だけ」を具体化するだけで、Response shapeは変えない。要求・理由は `SPEC-180` §81 `UCR-180-008` に記録した。

### UCR-030-005 — INCORPORATED（SPEC-030起票）

`SPEC-030` が記録した販売対象の表示名称の規則（`UCR-030-005`、`SPEC-030` §28 `BR-SAL-010`。プロジェクト所有者の決定、2026-12-08）のうち、本書が所有する部分を本改訂（v2.21.0）で反映した。現在の契約は本文を正とする。

- `API-ADM-ENT-SALES-003`、`API-ADM-GDS-004`、`API-ADM-KRK-SALES-003`: Bodyの `name` をtrimしてから `BR-SAL-010` で検証し、trim後の値を保存する。反する値は既存の `400 VALIDATION_FAILED` とし、どのfieldも変更しない。
- §28: 購入開始で作るOrder Item Snapshotの名称が `BR-SAL-010` に反する場合は、既存の `500 INTERNAL_ERROR` でfail closedとし、Order・Allocation・Hold・明細・replay記録を残さない（`UCR-030-002` のCurrencyと同じ扱い）。`API-PUR-ELG-001` のreason、`409` の `item_failures` には加えない。
- §61 Acceptance 59。
- 新しいerror code・reason・state・Capability・Operation・DB列は追加していない。名称のCHECKは `SPEC-100` `DB-SAL-003` が所有する。`API-PUR-ELG-001` と、`API-ORD-001`・`API-ORD-003` の `name`（購入時のSnapshot）の本文は変更しない。

### UCR-030-006 — INCORPORATED（SPEC-030起票）

`SPEC-030` が記録した金額の上限の規則（`UCR-030-006`、`SPEC-030` §28 `BR-SAL-011`。プロジェクト所有者の決定、2026-12-11）のうち、本書が所有する部分を本改訂（v2.22.0）で反映した。現在の契約は本文を正とする。

- `API-ADM-ENT-SALES-003`、`API-ADM-GDS-004`、`API-ADM-KRK-SALES-003`: Bodyの `unit_amount` が通貨の最小単位で0以上99,999,999以下の整数でなければ、既存の `400 VALIDATION_FAILED` とし、どのfieldも変更しない。
- §28: 購入開始で作るOrder Item Snapshotの単価が上限を超える場合は、既存の `500 INTERNAL_ERROR` でfail closedとする（`UCR-030-005` の名称と同じ扱い）。各単価が上限以内でも、作るOrderの合計が上限を超える場合は、既存の `422 DOMAIN_RULE_VIOLATION`（`details: null`）とする。いずれもOrder・Allocation・Hold・明細・replay記録を残さない。`API-PUR-ELG-001` のreason、`409` の `item_failures` には加えない。
- §24.1・§28: 購入開始の事前確認で読んだ現在の単価と要求数量から求めた合計が上限を超える場合は、段階3を評価も記録もせずtransaction Aへ進む（`SPEC-140` `SEC-ABU-029`。Pull Request #154 のレビューを受けたプロジェクト所有者の決定、2026-12-12）。
- §61 Acceptance 60。
- 新しいerror code・reason・state・Capability・Operation・DB列は追加していない。金額の上限のCHECKは `SPEC-100` `DB-MNY-003` が所有する。§11 のMoneyのwireの表現（decimal string）は変えない。

### UCR-030-007 — INCORPORATED（SPEC-030起票）

`SPEC-030` が記録したOrderのEventの規則（`UCR-030-007`、`SPEC-030` §28 `BR-ORD-021`。プロジェクト所有者の決定、2026-12-29）のうち、本書が所有する部分を本改訂（v2.40.0）で反映した。現在の契約は本文を正とする。

- `API-PUR-CART-001`: transaction Aでlock後に読めたItemのうち、販売条件の判定で `NOT_PUBLIC_OR_NOT_FOUND`（`API-PUR-ELG-001`）に当たらないItemの属するEventが2つ以上ある場合（存在しない参照と非公開のItemは比べる対象に含めず、非公開と不存在を応答で区別しない）は、他のItemの販売条件の判定の結果にかかわらず、既存の `422 DOMAIN_RULE_VIOLATION`（`details: null`）とし、Order・Allocation・数量counterの更新・replay記録を残さない。Currencyの `500` と §28 の名称・金額の上限の判定より先に判定する。購入開始の事前確認はEventを見ず、段階3の扱いはCurrencyと同じとする。Currencyの判定でも、非公開のItemを比べる対象に含めない（Pull Request #199 のレビュー。非公開と不存在を応答で区別しないため）。`API-PUR-ELG-001` のreason、`409` の `item_failures` には加えない。
- §61 Acceptance 75。
- 新しいerror code・reason・state・Capability・Operation・DB列は追加していない。`API-PUR-ELG-001`、`API-PUR-ENTRY-001`、`API-PUR-GDS-001`、§24.1、§32.1 の本文は変更しない。

### UCR-030-008 — INCORPORATED（SPEC-030起票）

`SPEC-030` が記録したEventの名称の規則（`UCR-030-008`、`SPEC-030` §28 `BR-EVT-006`。プロジェクト所有者の決定、2026-12-29）のうち、本書が所有する部分を本改訂（v2.40.0）で反映した。現在の契約は本文を正とする。

- `API-ADM-CNT-002`: Bodyの `name` がCR・LFを含む場合は、既存の `400 VALIDATION_FAILED` とし、どのfieldも変更しない。trimや除去・置換による補正をしない。
- §61 Acceptance 75。
- 新しいerror code・reason・state・Capability・Operation・DB列は追加していない。CHECK `ck_events_name_single_line` は `SPEC-100` §13.1 が所有する。`API-ADM-CNT-001`、`API-ADM-READ-004` の応答schema、公開readの応答schemaの本文は変更しない。

### UCR-110-021 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.23.0）で §21、§32（**応答**）、§32.2、§50、§61 Acceptance 61へ反映した（プロジェクト所有者の決定、2026-12-12。`FAILED_RETRYABLE` の `500` のerror codeは2026-12-13。`SPEC-000` §8）。新しいState・Capability・Operation・DB列は追加していない。§21 に加えたcode `WEBHOOK_SIGNATURE_INVALID` は §32 手順4・`SPEC-140` `SEC-PAY-007` が既に定めていたものである。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §21、§32、§32.2、§50、§61。
- 現在の仕様（改訂前）: §32 手順4と `SPEC-140` `SEC-PAY-007` は `400 WEBHOOK_SIGNATURE_INVALID` を定めるが、§21 のCanonical error mappingにこのcodeとRetryableがなかった。Webhookの応答が §19 / §20 のenvelopeを使うか、重複の `200` のbodyを定めていなかった。§50 はReceiptを保存できない場合を「`REL-WHK-003` の5xx」とし、statusとcodeを定めていなかった。§32.2 の `FAILED_RETRYABLE` の `500` もerror codeを定めていなかった。
- 要求する変更: §21 にStripe Webhookの `400 WEBHOOK_SIGNATURE_INVALID`（Retryable No）を加える。Webhookの応答も §19 / §20 のenvelopeとし、成功のbodyを `{"data":{},"meta":{"request_id":…}}` とする。Receiptを保存できないDBの一時障害を `503 DATABASE_TEMPORARY_FAILURE` とする。`FAILED_RETRYABLE` の `500` を `INTERNAL_ERROR`、`retryable: true` とする。
- 理由: codeとstatusは本文にあり、Retryableは `SPEC-150` `REL-WHK-001`（署名検証の失敗はretryableな業務失敗ではない）から `No` である。表と本文が食い違うと、error codeの一覧を表から導く実装とtestが本文の応答を返せない。envelopeを分けると `request_id` の返却と応答の組立てが2通りになる。envelopeを使うと `500` にもcodeが要る。`INTERNAL_ERROR` は §21 の既存のcodeで、Retryableが条件付きの行であり、`FAILED_RETRYABLE` は再試行が要る場合に当たる。
- 検討した別案: Webhookの応答をenvelopeなしのstatusだけにする案（Stripeはbodyを使わない）。専用の応答の組立てと `request_id` の扱いを別に定める必要があるため採らなかった。
- 変更しない場合の影響: error codeの一覧が §21 の表と本文で食い違ったままになり、Webhookの応答の形が実装ごとに揺れる。
- 影響を受ける可能性がある仕様書: SPEC-140（§83 は §20 のenvelopeを維持するとし、変更不要）、SPEC-150（`REL-WHK-003` の5xxを本書が具体化する。変更不要）、SPEC-120（`API-WHK-EML-001` の400のcodeは本UCRの対象外。§21 の行はStripe Webhookに限る）、SPEC-170（§78 に記録した）。
- 範囲外として残す事項: SPEC-120 の Resend Webhook の応答。

### UCR-140-005 — INCORPORATED（SPEC-140起票）

- **Status:** `INCORPORATED`（本改訂 v2.23.0）。§32 手順5（署名検証の成功の後の拒否）、§21 の `WEBHOOK_SIGNATURE_INVALID` の行の意味、§32.2、§61 Acceptance 61へ反映した。新しいerror code・state・Capability・Operation・DB列は追加していない。`stripe_webhook` のglobal rule（段階2）は手順5の前に評価し、`SPEC-140` `SEC-ABU-030` を変えていない。要求・理由・検討した別案は `SPEC-140` §101.11 `UCR-140-005` に記録した。

### UCR-110-022 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.23.0）で §32 手順6・8・9・16、§32.2、§61 Acceptance 62へ反映した。`SPEC-070` §17・§17.1 手順4（v2.5.0）に再受信の規則を、`SPEC-150` `REL-WHK-004`（v2.8.0）にworkerの確定の条件を加えた（プロジェクト所有者の決定、2026-12-12。`SPEC-000` §8）。新しいState・error code・Capability・Operation・DB列・indexは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §32、§32.2、§61。`SPEC-070` §17 `PAY-WHK-008`、§17.1 手順4。`SPEC-150` §26 `REL-WHK-004`。`SPEC-150` §9・§42、`SPEC-100` §22 の本文は変更しない。
- 現在の仕様（改訂前）: `SPEC-070` `PAY-WHK-008` と §32 は、再受信でReceiptが `PROCESSED` / `IGNORED` なら既存結果、`FAILED_RETRYABLE` なら同じEventとして再処理すると定めるが、`RECEIVED`（処理中、または処理していたprocessが途中で停止した）と `REVIEW_REQUIRED` の再受信の扱いとHTTP応答を定めていなかった。§32.2 の `REVIEW_REQUIRED → 200` は処理の結果の行で、再受信の行ではなかった。`SPEC-070` `PAY-IDM-003` は同じEvent IDの並行処理を1つの結果へ収束させるとする。§17.1 の順序ではReceiptの `RECEIVED` は確定より前にcommitされるため、並行する2回目は `RECEIVED` を見る。
- 要求する変更（決定）: (1) `RECEIVED` の再受信は業務処理を重ねて開始せず、`processing_state = 'RECEIVED' AND updated_at <= transaction_timestamp() - interval '8 seconds'`（`SPEC-150` §9 のhard deadline）を条件とする `updated_at` の条件付き更新に勝った1つのrequestだけが同じEvent / Business Causeとして引き継ぐ。それ以外は `503 TEMPORARY_UNAVAILABLE`。(2) `REVIEW_REQUIRED` の再受信は業務処理をせず `200`（`SPEC-150` `REL-WHK-005`）。(3) §32.2 に再受信の行を加える。(4) 引き継ぎに `updated_at` の条件付き更新（とそのための列の権限）が要ることを本文に書く。migrationと権限の付与の時期は本UCRで定めない。(5) Receiptの結果の確定（§32 手順16）は、作成・引き継ぎ・読取りのときの `processing_state` と `updated_at` を条件とする条件付き更新とし、0行のrequestは確定せず、Domainの変更をROLLBACKして `503 TEMPORARY_UNAVAILABLE` とする。`SPEC-150` §27 の内部retryと §42 の照合workerの確定も同じ条件とし、0行のworkerはDomainの変更をROLLBACKしてReceiptを変えない（2026-12-13、レビューの指摘による追加）。
- 理由: 既存の列（`updated_at`。`SPEC-100` `DB-TIM-003` によりrepositoryが同じUPDATE文で `transaction_timestamp()` へ更新する）と既存の値（8秒）だけで、新しいState・列・indexを足さずに、並行する2回目の業務処理を防げる。処理していたprocessが落ちた場合は、そのrequestは2xxを返していないのでProviderは再送しうる。再送が来た場合は、8秒を過ぎた後の再送が引き継ぐ。誤って `200` を返すと、最初の処理が途中で落ちたときにProviderの再送が止まり、Eventが `RECEIVED` のまま残る。(5) は、引き継ぎの条件付き更新が引き継ぐrequest同士を排他しても、8秒を過ぎた元のrequestの処理は止まらないためである。元のrequestが、引き継いだrequestの `PROCESSED` の確定の後に `FAILED_RETRYABLE` を保存すると、完了した結果が上書きされ、再送や内部retryが不要な再処理を始める。Business Causeの冪等性は業務効果の重複を防ぐが、Receiptの状態の逆行は防がない。workerについても同じで、workerが `FAILED_RETRYABLE` を読んで処理している間に再受信が `PROCESSED` を確定し、その後にworkerが古い失敗の結果を保存すると、Receiptが `FAILED_RETRYABLE` へ戻る。
- 検討した別案: (1) `RECEIVED` の再受信を常に同じEventとして再処理する（`FAILED_RETRYABLE` と同じ）案。業務の重複はBusiness Causeの冪等性で防げるが、並列の受信で業務処理が複数回始まるため採らなかった。(2) `RECEIVED` の再受信を常に `503` とし、止まった `RECEIVED` を `SPEC-150` §42 に新しい行を足して照合workerが拾う案。新しい照合の規則と閾値が要るため採らなかった。(3) 確定の前にReceiptを読み直して比べる案。読取りと更新の間に引き継ぎが入りうるため採らなかった（(5) は比較と更新を1文で行う）。
- 変更しない場合の影響: 並列の受信の2回目の応答を仕様から決められない。
- 影響を受ける可能性がある仕様書: SPEC-070（変更した）、SPEC-170（§32 のTestを加えた）、SPEC-150（§26 `REL-WHK-004` にworkerの確定の条件を加えた。§9 の値は参照するだけ。§26 `REL-WHK-002` の「既存のprocessed resultへ収束」は、処理中の再受信が `503` の後の再送で収束することと矛盾しない。§42 は変えない）、SPEC-100（`updated_at` は既存の列で、index・制約を変えない。変更不要）、SPEC-180（§22.2 の権限の記述に含まれる。変更不要）、SPEC-160（§30 の `duplicate` / `result` の値は、Webhookのeventを実装するPRで確認する。変更不要）。
- 範囲外として残す事項: ProviderがEventの再送をやめた後に `RECEIVED` のまま残ったReceiptの検出（別案(2)）。`FAILED_RETRYABLE` の再処理（再受信・内部retry・照合worker）が並行して業務処理を重ねて始めること自体（業務効果の重複はBusiness Causeの冪等性で、Receiptの逆行は(5)で防ぐ。再処理の開始の排他は本UCRでは定めない）。

### UCR-180-009 — INCORPORATED（SPEC-180起票）

- **Status:** `INCORPORATED`（本改訂 v2.23.0）。§32 手順3にcurrent / previousの2つの秘密による検証と、`SPEC-160` §30 への記録を加えた。応答とerror codeは変えない。要求・理由は `SPEC-180` §81 `UCR-180-009` に記録した。

### UCR-070-003 — INCORPORATED（SPEC-070起票）

- **Status:** `INCORPORATED`（本改訂 v2.23.0）。§32 手順5にトップレベルの `account` が欠落・nullのいずれでもないEventの拒否を加えた。新しいerror codeは加えていない。要求・理由・検討した別案は `SPEC-070` §55 `UCR-070-003` に記録した。

### UCR-110-023 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.24.0）で §29 手順3、§29 の「手順4〜11の分岐の応答」と「`FAILED` の後のreplay」、§18.1 `API-IDM-006` の2の例外、§28（共通の契約）、§61 Acceptance 63へ反映した（プロジェクト所有者の決定、2026-12-15。判定の順序・衝突の見つけ方・`retryable`・取得の確定的な失敗と回数・解決済みのAttempt・`FAILED` の後のreplay・結果の記録の競合・transaction Aの `SUCCEEDED` は2026-12-16。`SPEC-000` §8）。新しいerror code・State・Capability・Operation・DB列は追加していない。`SPEC-170` §32（v2.17.0）にTestの観点を加えた。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §29（`API-CHK-001`）、§61。
- 現在の仕様（改訂前）: §29 は、終端State（手順2）、使用不可のActive Checkout（手順3）、60秒以内の `PENDING` と `UNKNOWN`（手順4）、30秒の期限切れ（手順6）、手順12の確認の失敗の応答を定める。一方、(1) `FAILED` の後の新しいAttemptを `SPEC-070` `PAY-CHK-010` の販売条件で作れない場合と、Allocation / Holdが有効でない場合（`PAY-CHK-013`）、(2) StripeがSessionを作らずに確定的に拒否した場合（`SPEC-150` §8 の `PERMANENT_FAILURE`。Attemptは `FAILED`）、(3) transaction Bの再検証が不成立でAttemptを `UNKNOWN` にした場合、(4) transaction Bの保存の失敗・commitの成否不明、およびAttemptの結果を記録するtransactionの失敗、(5) 別のOrderとのSession IDの衝突の応答を定めていなかった。手順3の「そのcheckout URL」の取得元（Payment BindingにURLの列はなく、記録にもURLを保存しない。`API-IDM-007`）と、Stripe上のSessionが `open` でない場合の扱いも明記していなかった。Pull Requestの作成前のレビューで、(6) transaction Bでこの要求のAttemptが既に解決している場合（元の要求の停止中に §21.2 の照合が同じSessionをbindした場合など）の応答と、(7) 最新のAttemptが `FAILED` のOrderへの同じkeyのreplayで新しいAttemptを作ってよいか（`API-IDM-006` の2の「新しいBusiness Causeを作らない」との関係）も定まっていないと分かった。Pull Request #160 のレビューで、(8) 手順6〜7の結果を記録する時点で、元の要求の停止中に購入の継続や §21.2 の照合がAttemptを変えていた場合（`SUCCEEDED` を `FAILED` で上書きする、`UNKNOWN` を `FAILED` にして新しいAttemptを許す、など）の扱いも定まっていないと分かった。PR-L1-3c（実装）のレビューで、(9) 手順4（transaction A）でOrderが `PREPARED` で、最新のAttemptが `SUCCEEDED` で、そのPayment Bindingがない場合の応答も、手順4と (1)〜(8) のどれにも当たらないと分かった（(6) はtransaction Bの場合だけ）。
- 要求する変更（決定）: (1) `409 STATE_CONFLICT`（`details: null`）。ただし、新しいAttemptを作るか、起点を記録してStripeを呼ぶ場合（Attemptがない、`FAILED`、起点が `NULL` の `PENDING`）に限り、起点が記録済みの `PENDING` と `UNKNOWN` のAttemptはAllocation / Holdの有無によらず既存の手順4（60秒を過ぎた `PENDING` の変換を含む）の `424` とする。(2) `500 INTERNAL_ERROR`（`retryable: false`）。同じkeyの以前のcallの結果が不明なら確定に当たらず、`UNKNOWN` として `424`。(3) `424 STRIPE_TEMPORARY_FAILURE`（retryable。回復は `SPEC-150` §21.2）。AttemptがPENDING・UNKNOWNでそのPayment Bindingがない場合に限る。(4) `503 DATABASE_TEMPORARY_FAILURE`（URLを返さない）。(5) `500 INTERNAL_ERROR`（`retryable: false`。Consistency Failureとしてlogし、Reviewは §21.2 の照合が扱う）。transaction Bの読取りで見つけた場合も一意制約（`23505`）で見つけた場合も同じとし、(3) は金額・通貨・失効時刻・Payment Deadline・Karaokeの時間条件・Orderの状態・Allocation / Holdの不成立に限る。(6) この要求のAttemptに同じSessionのactiveなPayment BindingがありOrderが `AWAITING_PAYMENT` なら、手順12の確認の後に `200`（`reused: true`）。その他の解決済みのAttempt（Bindingのsessionの不一致、Bindingがあるが `AWAITING_PAYMENT` でない、`SUCCEEDED`・`FAILED` でBindingがない）は `500 INTERNAL_ERROR`（`retryable: false`、Consistency Failureとしてlog）。(7)（本文の「`FAILED` の後のreplay」）作ってよい（`PAY-CHK-010` に従う）。`API-CHK-001` と購入開始（§28）のreplayの両方に適用する（購入開始への適用はプロジェクト所有者の決定、2026-12-21）。`API-IDM-006` の2に、この新しいAttemptを「新しいBusiness Causeを作らない」の明示的な例外として加える（記録は重ねて作らない。Pull Request #160 のレビューで、例外を冪等性の規則の側に明記する必要が分かった）。(8)（本文の7）結果の記録はOrder → Attemptのlockの後にAttemptの状態を確かめ、`FAILED` は `PENDING` からだけ、`UNKNOWN` は `PENDING`・`UNKNOWN` からだけ変える。当たらなければAttempt・Orderを変えずに `424 STRIPE_TEMPORARY_FAILURE`（retryable）とし、再送は手順1以降で判定する。(9)（本文の8）`500 INTERNAL_ERROR`（`retryable: false`）。Providerを呼ばず、Attempt・Order・Payment Bindingを変えず、Consistency Failureとしてlogする。(1)〜(9) の記録（§18.1）は、それまでに書いたものだけを残し、新たに書かない。手順3の「そのcheckout URL」は、StripeのSessionをDB transactionの外で1回（`SPEC-150` §9 の10秒。§11 の上限の範囲で、要求の中では再試行しない）read-onlyで取得した `url` とし、取得したSessionが `open` でなければ使用可能でないとして手順3と同じ `409`、取得の一時失敗は `424`、確定的な失敗（認証の失敗、Sessionが見つからない、要求の拒否）は `500`（`retryable: false`）とする。取得にかかる時間は手順3の単調時計の経過に数え、取得が失敗した場合と `open` でない場合はNOOPの記録を書かない。
- 理由: 実装が分岐ごとに独自のcodeを選ぶと、`SPEC-050` `PG-XFN-001` の再試行の表示と、`SPEC-150` §13 のClientの再試行・照合の前提が揃わない。既存のerror codeだけで表せ、新しいState・API・Capabilityを要しない。(1) の範囲を限ったのは、起点が記録済みのAttemptはSessionが作られた可能性があり、既存の手順4と `SPEC-150` `REL-PAY-013`（購入の継続による `UNKNOWN` への変換）を変えないためである。(3) をPENDING・UNKNOWNのAttemptに限ったのは、照合が既にbindしたAttemptを `SUCCEEDED` から `UNKNOWN` に戻さないためである。(5) を見つけ方で分けないのは、同じ事象で初回の応答が変わらないようにするためである。(6) の `200` は、同じSessionが既に正しくbindされており、`PAY-CHK-012` の再利用と同じ意味になるためである。`retryable: false` は、(2)・(5)・(6) の `500`・取得の確定的な失敗がいずれも同じ原因のまま再送しても成功しないためである（`API-CHK-001` での同じOrderの再試行の表示は `PG-XFN-001` がOrderの状態から決めるので妨げない）。取得を1回にするのは、要求の中の再試行とClientの再送で再試行の層が2つにならないようにするためである（`SPEC-150` `REL-RTY-006`）。1回は `SPEC-150` §11 のread-only lookupの上限の範囲内である。(7) は、`SPEC-150` §8 で明確に未受理と確定して `FAILED` になった後のretryableな応答（`424`）の同じkeyの再送を意味のあるものにするためであり、Orderの支払可能なActive Checkoutは最大1つ（`PAY-CHK-011`）なので重複は生じない。(8) は、元の要求の停止中に別の経路で解決したAttemptを古い結果で上書きせず、`UNKNOWN` のAttemptを `FAILED` にして同じOrderに支払可能なSessionを2つ作る経路（`PAY-CHK-009`・`PAY-CHK-011`）を閉じるためであり、`424` の再送は現在の状態（`SUCCEEDED` なら手順3、`UNKNOWN` なら手順4）に収束する。(9) は、transaction BがAttemptの `SUCCEEDED` とPayment Bindingを同じcommitで保存するので通常は起きない不整合であり、同じOperationの (6) の「`SUCCEEDED` なのにPayment Bindingがない」場合の `500` と揃えるためである。URLをDBに保存しないのは、`API-IDM-007` の趣旨（記録にCheckout URLを保存しない）に合わせ、`SPEC-100` §21 の列を増やさないためである。
- 検討した別案: (1) を `410 BUSINESS_OPPORTUNITY_EXPIRED` とする案（購入開始の応答のcodeの集合が増える）。(1) をAttemptの状態によらず `409` とする案（`REL-PAY-013` の例外を `SPEC-150` に書く必要がある）。(2) を `424` とする案（再送で新しいAttemptを作っても同じ理由で失敗し続ける）。(3)・(5) を `409 CONSISTENCY_REVIEW_REQUIRED` とする案（Caseを起票しないのに「review必要」と返す）。(5) を見つけ方で `424` と `500` に分ける案。(4) を `424` とする案。(6) をすべて `500` とする案。取得を §11 のread-only lookupの範囲（最大4回・15秒）で再試行する案。(7) で新しいAttemptを作らず `409` とする案（新しいAttemptに別のkeyが要り、`FAILED` の後のretryableな応答の意味が弱くなる）。購入開始の経路だけ (2)・(5) を `retryable: true` にする案（同じcodeで経路によりretryableが変わる）。(8) で `409 STATE_CONFLICT` とする案（再送で現在の状態に収束できるのにretryableでなくなる）。(9) を §30 `API-ORD-002` の表（`PREPARED` で `SUCCEEDED` かつPayment Bindingがなければ取り消さない）と揃えて `424` とする案と、後続のUCRに回す案。手順3の取得元として `payment_bindings` にURLの列を加える案（`SPEC-100` の変更とmigrationが要る）。いずれも採らなかった。
- 変更しない場合の影響: `API-CHK-001` と購入開始の失敗応答が実装の判断に依存し、Web（`PG-XFN-001`）の再試行の可否の表示とTestの期待値が仕様から決まらない。
- 影響を受ける可能性がある仕様書: SPEC-070（§12・§13。`PAY-CHK-009`〜`PAY-CHK-013` と §13 の「同一OrderのCheckout retryを許可する」を参照するだけ。変更不要）、SPEC-150（§8・§9・§11・§21.1・§21.2・`REL-PAY-013`・`REL-GEN-008`。分類と回復を参照するだけで、判定の順序を変えない。変更不要）、SPEC-050（`PG-XFN-001` §16.4・§16.6 はOrderの状態とAllocation / Holdの有効性で再試行を表示する。購入開始の失敗応答は §20 のenvelopeで `order_ref` を持たないため、retryableでない応答（(2)・(5)・(6) の `500`、`409`）の後は、Webは `API-ORD-001`（Mypage）で `PREPARED` のOrderを見つける前提とする。既存の `424`・`503` の後に同じkeyで再送しない場合も同じ。変更不要）、SPEC-100（§21 の列、`DB-PAY-002` を参照するだけ。`DB-TXN-003` の「binding保存に失敗した場合はAttemptを `UNKNOWN` で追跡」は、(4)・(5) で後続のtransactionが `PENDING` のままのAttemptを `UNKNOWN` と記録してよいこと、記録できなければ `REL-PAY-013` の60秒で `UNKNOWN` になることで満たす。変更不要）、SPEC-160（`OBS-PAY-003` を参照するだけ。変更不要）、SPEC-170（§32 のTestを加えた）。先にmergeされた `UCR-150-008`・`UCR-150-009`（`SPEC-150` v2.9.0）に合わせ、3・5の照合の判定不能（`REL-PAY-015` の即時の判定不能は30分を待たない）と、7の照合の `FAILED`（非作成 / 再利用不能の確定。基準は `REL-PAY-014`）の記述をそろえた（応答は変えない）。
- 範囲外として残す事項: 上の分岐以外の予期しない不整合は §21 の `500 INTERNAL_ERROR` の一般の扱いのままとする。(5) のCaseの起票とOrder `REVIEW_REQUIRED` は §21.2 の照合（PR-L1-3d）が扱う。(6) の `500` と (9) のAttemptは `SUCCEEDED`・`FAILED` で §21.2 の対象（`UNKNOWN` と60秒を過ぎた `PENDING`）に入らないため、これらの不整合をどの照合が検出し、Caseを起票するか（`SPEC-150` §42 のOrder `PREPARED` の行など）はPR-L1-3dで確かめる。購入開始（§28）の失敗応答に `order_ref` を載せるかは、必要なら別のUCRで扱う（単品の購入開始の `409 STATE_CONFLICT` が、Orderを作らなかった販売条件の不成立と、Orderを作った後の手順12・(6) の `409` のどちらかをWebが区別できないことを含む）。(6) の `200` は手順6で得た `url` をStripe上のSessionの状態を確かめずに返すため、照合のbindの後に別の要求が支払を済ませていれば完了済みのSessionのURLを返しうる（二重の支払にはならない）。Orderが `CONFIRMED` まで進んでいれば (6) の `500` と `CONSISTENCY_FAILURE` のlogになり、実害のない順序の違いによる誤検知となる。これらは本UCRでは扱わない。
- **残作業:** 実装（PR-L1-3c）。merge済みのPR-L1-3b（#146）のprepareはAttemptの分類の前にAllocation / Holdを確かめるので、(1) の範囲に合わせて確認の位置を移す修正が要る。bindの結果は、transaction Bの読取りで見つけたSession IDの衝突（`SESSION_MISMATCH` でAttemptを `UNKNOWN` にしたもの）を (5) の `500`、`already_bound` を (6) の `200`（手順12の確認の後）、`ATTEMPT_NOT_BINDABLE` と自Attemptの `SESSION_MISMATCH` を (6) の `500` に写す。結果の記録の `unchanged` は (8)（本文の7）の `424` に写す（merge済みの記録は既に (8) の条件で変える）。prepareの `unresolved`（`creationResult: SUCCEEDED`）は (9)（本文の8）の `500` に写す。

### UCR-150-010 — INCORPORATED（SPEC-150起票）

- **Status:** `INCORPORATED`（本改訂 v2.26.0）。§30 `API-ORD-002` の手順3に `SPEC-150` `REL-PAY-016` の手順を参照として加え、表の `AWAITING_PAYMENT` の3行（`200`・`409 STATE_CONFLICT`・`424 STRIPE_TEMPORARY_FAILURE`）を `REL-PAY-016` の3つの結果に対応づけ、表の下に、終了の確認の後に `checkout.session.expired` のWebhookが先にOrderを `EXPIRED` にした場合は既存の `409 STATE_CONFLICT` の行になることを加えた。応答、error code、記録（§18.1）の位置は変えない。要求・理由・検討した別案は `SPEC-150` §67 `UCR-150-010` に記録した。

### UCR-110-024 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.28.0）で §48（`API-ADM-ROL-001`〜`003`）と §61 Acceptance 65へ反映した（プロジェクト所有者の決定、2026-12-22。`SPEC-000` §8）。ROL-002のConflictsの冒頭にあった「/ `409 STATE_CONFLICT`」は、要求2と食い違うため削った。新しいState・Capability・Operation・error code・DB列は追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §48 `API-ADM-ROL-001`〜`003` のResponseとConflicts、§61。
- 現在の仕様（改訂前）: ROL-001のitemは「`role_assignment_ref`、target profile public ref、`role`、`state`、granted / revoked time、safe actor summary」とだけあり、JSONのkey名とsafe actor summaryの中身が定義されていなかった。ROL-002のConflictsは「duplicate active assignmentは2件目を作らず既存result / `409 STATE_CONFLICT`」で、どちらを返すかが決まっていなかった。self grant / last-administrator lossは「通常操作で成立させない」とあるが、HTTP statusとerror codeがなかった。ROL-003のConflictsは「`409 STATE_CONFLICT` / `403 AUTHORIZATION_DENIED`」で、どちらがどの場合かが書かれていなかった。
- 要求する変更（決定）:
  1. itemとROL-002 / ROL-003の応答を同じstrict objectのRole Assignment summaryとする（key: `role_assignment_ref`、`target_profile_ref`、`role`、`state`、`granted_at`、`revoked_at`、`granted_by_profile_ref`、`revoked_by_profile_ref`）。safe actor summaryは付与者・解除者のBusiness Profile Public Referenceだけとし、Email・表示名は返さない。
  2. 別のkeyによる二重付与は `200` で既存のassignmentを返す（§52 の existing assignment reuse）。
  3. Actor自身を対象とする付与・解除は、Roleを問わず `403 AUTHORIZATION_DENIED`（`SEC-AZ-011`、`SPEC-060` Acceptance 7）。
  4. 付与・解除のtransactionの中で（`ADMINISTRATOR` の付与・解除はadvisory lockの後に）Actor自身の `ADMINISTRATOR` が `ACTIVE` かを再評価し、失効していれば `403 AUTHORIZATION_DENIED`。advisory lockは `ADMINISTRATOR` の付与・解除だけで取り、`STAFF` では取らない。
  5. 最後の有効Administratorを失わせる解除は `409 STATE_CONFLICT`。
  6. 対象のBusiness Profile・Auth Identity・assignmentがない場合は `404 RESOURCE_NOT_FOUND`。
  7. 条件が重なる場合の判定の順序は、`404` → Actor自身が対象の `403` → （`ADMINISTRATOR` はlockの後に）Actorの再評価の `403` → 既存結果の `200` → 最後の有効Administratorの `409` とし、権限による拒否を状態による応答より先にする（2026-12-22、内部レビューの指摘を受けた追加の決定）。
- 理由: 応答のkeyがないと、api-contractのschemaとRPCの型、Web（`PG-ADM-021`）との契約を確定できない。statusとcodeがないと、Testの期待値（`SPEC-170` §30、`TST-CON-002`）を仕様から決められない。2は、記録の喪失後の同じkeyの再送と別keyの重複を区別できないため（`TST-IDM-008`）、§52 と同じ既存結果へ収束させる。3は、`AR-ROLE-008` が `ADMINISTRATOR` だけを挙げる一方、`SEC-AZ-011`・`SPEC-130` §38.2・`SPEC-060` Acceptance 7がRoleを限定していないため、すべてを同時に満たす側に揃えた。4は、`SPEC-170` §30「Role Assignment create/revokeは `role_assignment.manage` とcurrent stateを再評価」に従い、3人以上のAdministratorが互いを同時に解除する場合に、先に解除されたActorの要求が成立しないようにするため。5の最後のAdministratorの保護は、Actorの権限不足ではなく現在の状態による不成立なので `409` とした。
- 検討した別案: 2を `409 STATE_CONFLICT` とする案（同じkeyの再送が記録の期限後に `409` になり、Clientが成功を判定できない）。3を `ADMINISTRATOR` に限る案（Administratorが自分に `STAFF` を付けられるが、`SEC-AZ-011` と食い違う）。4を行わず人数の再評価だけにする案（2人のAdministratorの相互解除では1人が残るが、3人以上では失効済みのActorの解除が成立しうる）。5を `422 DOMAIN_RULE_VIOLATION` とする案（現在の状態に依存する不成立を表す既存の `409` と分かれる）。
- 変更しない場合の影響: keyとcodeを実装者が独自に決めることになり、Web（PR-W-6x）との契約とTestの期待値が後から変わる。
- 影響を受ける可能性がある仕様書: SPEC-130（§37.2の表示項目、§38.3「`409` / existing resultに応じて『already active』と表示」、§39.4。いずれも本改訂の応答で表示でき、変更不要）、SPEC-060（§22、Acceptance 7。変更不要）、SPEC-140（`SEC-AZ-010`〜`012`。変更不要）、SPEC-160（§36.3、§37のAudit。変更不要）、SPEC-170（§30の項目を本改訂の応答で検証する。本文の変更は不要で、Test Case IDは実装のWork Planが割り当てる）、SPEC-100（§14.2。変更不要）。
- 範囲外として残す事項: §48.3の日時rangeの `Asia/Tokyo` 業務日の正規化と `z.string().datetime()` の関係（Admin list共通の論点）。これは `UCR-110-025`（v2.27.0）で扱った。

### UCR-110-025 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.27.0）で §48.3 の共通の段落と §61 Acceptance 64へ反映し、`SPEC-130` §51（v2.6.0）にWebの変換を加えた（プロジェクト所有者の決定、2026-12-23。要求する変更の5・6は Pull Request #170 のレビューを受けた2026-12-24の決定、5のcursorの照合の値は同じレビューを受けた2026-12-26の明確化。`SPEC-000` §8）。§48.3 の各schema（`z.string().datetime()`）は変えていない。新しいerror code・State・Capability・Operation・DB列は追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §48.3（Admin listの日時range。§48.3.1 `created_from` / `created_to`、§48.3.2 `issued_from` / `issued_to`、§48.3.3・§48.3.4 `usage_from` / `usage_to`、§48.3.6 `created_from` / `created_to`・`completed_from` / `completed_to`、§48.3.7 `granted_from` / `granted_to`、§48.3.8 `opened_from` / `opened_to`）、§61。
- 現在の仕様（改訂前）: §48.3 の共通の段落は「日時rangeは`from` inclusion / `to` inclusionとし、serverで`Asia/Tokyo`業務日をinstantへ正規化する」と定める。一方、各schemaの日時rangeは `z.string().datetime()` で、UTC instant（`Z`）だけを受け付け、日付だけの値やoffset付きの値を受け付けない。serverが業務日をどのinstantへ正規化するのか（入力のinstantをその業務日の始まり・終わりへ広げるのか、そのまま比較するのか）と、`from` が `to` より後の場合の応答が書かれていなかった。PR-L2-4a（`API-ADM-ROL-001`）のレビュー（Pull Request #168）で、契約を確定するよう指摘された。
- 要求する変更（決定）:
  1. `z.string().datetime()` の日時range（`*_from` / `*_to`）はUTC instantとして受け、serverは入力のinstantそのものを両端に含めて比較する。serverは入力を `Asia/Tokyo` の業務日の始まり・終わりへ広げない。
  2. `from` が `to` より後の場合は `400 VALIDATION_FAILED` にせず、該当なしのpageを返す。
  3. `Asia/Tokyo` の業務日での絞り込み（`SPEC-130` §51 の日付のrange）は、Webがその日の始まり（00:00:00.000000）と終わり（23:59:59.999999）を `Asia/Tokyo` で求め、UTC instantへ変換して `from` / `to` に送る。例えば2026-12-22の1日は、`from=2026-12-21T15:00:00.000000Z`、`to=2026-12-22T14:59:59.999999Z` である。
  4. Date-onlyの項目（§48.3.3 `usage_date`）は、§10 のとおりserverが `Asia/Tokyo` の業務日として解釈する。共通の段落の「業務日の正規化」は、この項目にだけ当たる。
  5. `z.string().datetime()` は小数秒の桁数を制限しないが、比較する列（`timestamptz`）はmicrosecond精度である。入力の小数秒がmicrosecondより細かい場合は、`from` をmicrosecondへ切り上げ、`to` をmicrosecondへ切り下げてから比較し、DBが表せる時刻について1の比較結果（入力のinstantそのものを両端に含める）を保つ。schemaは変えず、7桁以上の小数秒を `400` にしない。§12 `API-QRY-005` でcursorを結び付ける「正規化したfilterの値」は、この切り上げ・切り下げの後の値とする。丸めの後の値が同じ入力は同じfilterとしてcursorを受け付け、異なれば `400 VALIDATION_FAILED` とする。
  6. 2の該当なしのpageは、cursorを含む他の検証をすべて通過した要求に限る。cursorのfilterの不一致（§12 `API-QRY-005`、§61 Acceptance 48）は、範囲が逆転していても `400 VALIDATION_FAILED` とする。5の切り上げ・切り下げの後に `from` が `to` より後になる場合も2に当たる。
- 理由: 各schemaはUTC instantしか受け付けないので、serverが業務日へ広げると、Webが送ったinstantと異なる範囲を比べることになり、送った範囲の外の行が含まれる（例えば `to=2026-12-22T00:00:00Z` を東京の2026-12-22の終わりまで広げると、東京の2026-12-22 09:00より後の行も含まれる）。入力のinstantをそのまま比べれば、境界の扱いはWebが決めた範囲と一致し、cursorのbinding（§12 `API-QRY-005`）もその値に結び付けられる。業務日の境界は、画面で日付を入力させるWeb（`SPEC-130` §51）が `Asia/Tokyo` で求めれば足りる。2は、filterの組み合わせとして矛盾していても要求の形式は正しく、該当なしは空の一覧で表せるため。5は、入力をそのまま `timestamptz` へ変換すると最も近いmicrosecondへ丸められ、`to` が切り上がって指定した上限より後の行が含まれうるため（`from` が切り下がれば下限より前の行が含まれうる）。5のcursorの照合を丸めの後の値で行うのは、DBで比べる範囲が同じ要求を同じfilterとして扱い、比べる値と結び付ける値を1つにするため（丸める前の値で照合すると、同じ結果を返すfilterのcursorを拒否することになる）。6は、cursorの検証を範囲の逆転より先に行わなければ、変更前のfilterのcursorが黙って受け付けられ、Acceptance 48 と食い違うため。
- 検討した別案: (A) schemaを日付（`YYYY-MM-DD`）に変え、serverが `Asia/Tokyo` の業務日の始まりから翌日の始まりの前までへ広げる案（すべてのAdmin listのschemaが変わり、時刻の単位で絞り込めなくなる）。(B) 日付とinstantの両方を受け付け、日付だけを業務日へ広げる案（schemaとcursorのbindingの規則が増え、同じ範囲を2通りに書ける）。(C) 入力のinstantを含む業務日の始まり・終わりへserverが広げる案（送ったinstantと比べる範囲が異なり、Webが時刻で絞り込めない）。`from` が `to` より後の場合を `400 VALIDATION_FAILED` とする案（要求の形式は正しく、空の一覧で表せる）。小数秒が7桁以上の値を `400 VALIDATION_FAILED` とする案（すべてのAdmin listのschemaに精度の制約を加えることになり、DBが表せる範囲では5で同じ比較結果を得られる）。いずれも採らなかった。
- 変更しない場合の影響: serverが業務日へ広げるかどうかを実装ごとに決めることになり、Admin listごとに東京の日付の境界の行の扱いが変わる。Web（`SPEC-130` §51）が何を送ればよいかと、Testの期待値（境界の行を含むか）が仕様から決まらない。
- 影響を受ける可能性がある仕様書: SPEC-130（§51 に、日付のrangeをWebがinstantへ変換して送ることを加えた。v2.6.0）、SPEC-050（Admin pageの日付の入力。`SPEC-130` §51 を参照するだけで、変更不要）、SPEC-170（日時rangeの境界のTestは、実装のWork PlanがTest Case IDを割り当てる。本文の変更は不要）、SPEC-100（各列は `timestamptz` で、変更不要）。
- 範囲外として残す事項: 日付の入力欄・既定の範囲などの画面の表示（`SPEC-130` の画面の章）。

### UCR-110-026 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.29.0）で §48 `API-ADM-ROL-003` と §61 Acceptance 66へ反映した（プロジェクト所有者の決定、2026-12-23。`SPEC-000` §8）。新しいerror code・State・Capability・Operation・DB列は追加していない（`415 UNSUPPORTED_MEDIA_TYPE`・`400 MALFORMED_REQUEST`・`400 VALIDATION_FAILED` は §21 の既存のcodeである）。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §48 `API-ADM-ROL-003`、§61。
- 現在の仕様（改訂前）: `API-ADM-ROL-003` にBodyの定義がなかった。§54 はPATCH / POSTのbodyをoperationごとにstrictなobjectで定義し、未知のfieldを拒否するよう求めている。同じく対象をpathで指定するPOST（`API-ORD-002`、`API-ADM-HOF-003`、`API-ADM-REC-003`〜`007` など）は `Body: {}` を明記している。PR-L2-4b（`API-ADM-ROL-002` / `003`）の内部レビューで、bodyを検査するか読まないかが仕様から決まらないと指摘された。
- 要求する変更（決定）:
  1. `API-ADM-ROL-003` のBodyを `{}` とし、strict objectとする。target state、Role、Capability、解除者の値を受け取らない。
  2. 未知のfieldは `400 VALIDATION_FAILED`、JSONでないbody（空のbodyと重複したkeyを含む）は `400 MALFORMED_REQUEST`、JSONでないContent-Typeは `415 UNSUPPORTED_MEDIA_TYPE` とする（§21 の既存の対応）。
  3. bodyの検証は、Role + Capabilityの確認（`403`）の後、pathの検証とassignmentの照会の前に行う（`API-ORD-002` と同じ）。bodyの誤りはassignmentを照会せず、段階3（§24.1）を記録しない。
  4. Transport Idempotencyのrequest digest（§18.1）のbodyは検証後の値（`{}`）とする。改訂前の実装が固定の `{}` をdigestに使っていた記録とも一致する。
- 理由: §54 のstrictな定義の対象が `API-ADM-ROL-003` だけ定まっていなかった。同じ形のPOSTと揃え、Clientが送ったstateやRoleを黙って無視しない（mass assignmentの防御の層を欠かさない）。bodyの検証を照会の前に置くのは、形の不正な要求でDBを読まず、段階3のcounterを消費しないためである（`SPEC-140` `SEC-ABU-029`）。
- 検討した別案: (A) bodyがない要求と `{}` の両方を受け付ける案（同じ形のPOSTと受け付ける要求が異なり、Clientの実装が2通りになる）。(B) 改訂前のとおりbodyを読まない案（§54 と食い違い、Clientが送った値を黙って無視する）。いずれも採らなかった。
- 変更しない場合の影響: `API-ADM-ROL-003` だけがbodyを検査しないPOSTになり、§54 と食い違う。管理画面（`SPEC-130` §39）が送るbodyの契約が曖昧なままになる。
- 影響を受ける可能性がある仕様書: SPEC-130（§39 の解除の操作。管理画面は `{}` を送る。変更不要）、SPEC-140（`SEC-ABU-029`。段階3の位置は変えない。変更不要）、SPEC-170（Testの期待値は実装のWork PlanがTest Case IDを割り当てる。本文の変更は不要）。
- 範囲外として残す事項: Bodyの行がない他のaction型のPOST（`API-ADM-CNT-007` / `008`、`API-ADM-KRK-004` / `005` など）。いずれも未実装で、それぞれの実装の作業で扱う。

### UCR-110-028 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.43.0）で §48.1（`API-ADM-ENT-SALES-001`〜`003`）、§18.1 `API-IDM-004` のただし書き、§61 Acceptance 46（`API-ADM-ENT-SALES-003` のNOOPを、判定したtransactionで記録とAuditを書くOperationに加える）と Acceptance 72へ反映した。Pull Request #176 のレビューを受けて、要求9（§48.1 保存値）と要求10（`003` のTransactionの書き方）を加えた（プロジェクト所有者の決定、2026-12-26。`SPEC-000` §8）。新しいerror code・State・Capability・Operation・DB列は追加していない（`400 VALIDATION_FAILED`・`409 STATE_CONFLICT`・`422 DOMAIN_RULE_VIOLATION` は §21 の既存のcodeである）。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §48.1 `API-ADM-ENT-SALES-001`〜`003`、§61。
- 現在の仕様（改訂前）: `API-ADM-ENT-SALES-003` のBody allowlistはfield名だけで、`name`・`unit_amount` 以外の型・範囲が定まっていなかった。Zodは期間の前後を「両方がbodyにある」場合だけ定め、片方だけを送って現在の値と前後が逆になる場合のstatusがなかった。空のbody、値が変わらない要求、`expected_updated_at` の形式と比較の精度（応答の `updated_at` は §10 のミリ秒、DBはマイクロ秒）、`409` と `422` の判定の順序が定まっていなかった。`API-ADM-ENT-SALES-001` のitemの「sales period」のkey名がなかった。PR-L2-6（`API-ADM-ENT-SALES-001`〜`003` の実装）の計画で、api-contractのschema、Web（`SPEC-130` `PG-ADM-006`）との契約、Testの期待値を仕様から決められないと分かった。
- 要求する変更（決定）:
  1. Bodyの型と範囲: `unit_amount` はJSONの整数（0〜99,999,999。`SPEC-030` `BR-SAL-011`）。`sales_capacity` は0〜2,147,483,647、`purchase_limit` は1〜2,147,483,647の整数。`currency` は `^[A-Z]{3}$`。日時（`sales_*`・`checkin_*`・`expected_updated_at`）は応答と同じisoUtc（ミリ秒3桁と `Z`、年は0001〜9999）だけを受ける。`description`・`checkin_opens_at`・`checkin_closes_at` だけが `null` を受け（`null` で値を消す）、他のfieldの `null` は拒否する。`description` はtrimせず、well-formedでない値とU+0000を含む値（PostgreSQLの `text` が保持できない）を拒否する。違反は `400 VALIDATION_FAILED`。
  2. 編集field（`expected_updated_at` 以外）が1つもないbodyは `400 VALIDATION_FAILED`（`API-ADM-CNT-020` の「1つ以上」と同じ）。
  3. 対象の行をlockした後、現在の値とbodyの値を合わせた値で期間を再評価し、違反は `422 DOMAIN_RULE_VIOLATION`（`details: null`）とする。両方のfieldがbodyにある場合の違反は、改訂前のとおりZodの `400`。
  4. `expected_updated_at` は、lockした行の `updated_at` をミリ秒へ切り捨てた値と比べ、不一致は `409 STATE_CONFLICT`。`updated_at` は、本Operationの更新と、購入の開始・解放・確定によるcounterの更新のいずれでも、millisecondへ切り捨てた表記で前値より必ず進むこと（`SPEC-100` `DB-TIM-004`）を明記する。`updated_at` の進め方と、本Operationを含むartifactのdeploy・rollbackの条件は本UCRでは定めず、`expected_updated_at` を受けるOperationに共通の規則として `DB-TIM-004`（`UCR-100-007`）に従う。
  5. 判定の順序: Transport Idempotency → `404` → `409 STATE_CONFLICT` → `422`（期間 → 定員 → 通貨）→ 成功。
  6. 値が1つも変わらない要求は、行（`updated_at` を含む）を更新せず、`200` で現在のOfferingを返す。Transport Idempotencyの記録とNOOPのAuditは、NOOPを判定したtransactionで書き、どちらかの書込みが失敗すれば全体をrollbackする。§18.1 `API-IDM-004` の「記録だけを書く最小のtransaction」の例外（§46.1 の5・10 と同じ扱い）に本Operationを加える（Pull Request #176 のレビューの指摘を受けたプロジェクト所有者の決定、2026-12-29）。あわせて、`API-IDM-004` の「このtransactionの失敗は上記の `503` とする」を、最小のtransactionと例外の判定したtransactionの失敗の応答はINSERTの失敗と同じ（DB障害・retry上限なら `503`、その他は §21・§50）と書き改める。「上記の `503`」に当たる記述が前になく、例外の文の直後にあるため、判定したtransactionの恒久的な失敗まで retryable な `503` と読めたためである（同じ決定）。
  7. Bodyに `currency` があれば、対象の行の現在の値と同じでも、他の販売設定と比べる（改訂前の文言どおり）。他の販売設定の行はlockしない。比べる前に、対象の行をlockするより前に、初期データの投入（`SPEC-100` `DB-SEED-002`）と同じ `pg_advisory_xact_lock(hashtext('app:initial-data-seed'))` を取得する（Pull Request #176 のレビューの指摘を受けたプロジェクト所有者の決定、2026-12-28）。
  8. `API-ADM-ENT-SALES-001` のitemのsales periodは `sales_starts_at`・`sales_ends_at` の2つのkeyとし、`unit_price` は §11 Moneyとする。
  9. DBから読んだ行が応答schemaを満たさない場合（API以外の経路で保存された、UTCで年0001〜9999の外の時刻などを含む）は、`001`〜`003` とも `500 INTERNAL_ERROR` とし、`003` はcommitの前に検査して行・記録・Auditを残さない（§48.1 保存値。`API-ADM-READ-004` の1と同じ考え方）。
  10. `003` の「single DB transaction」は成功（値の変更と、値が変わらない要求）に適用し、`409`・`422` の拒否のAuditは業務のtransactionの後の短い専用transaction（`SPEC-160` §36.3）で書く。
- 理由: 型とstatusがないと、api-contractのschemaとRPCの型、Webとの契約、Testの期待値を仕様から決められない。3は、合成後の値の検証が現在のDBの状態に依存する業務規則の判定であり（§21 の `422`）、CHECKの `23514`（§50。利用者の入力の誤りへ変換しない）に頼らないため。4は、Clientが持てる値はミリ秒の応答だけで、マイクロ秒で比べると常に不一致になるため。日時の形式は、公開情報の管理（`API-ADM-CNT-002`・`020`）の実装と揃える。6は、値の変わらない再送のたびに `updated_at` が進み、他の管理者の `expected_updated_at` を不要に `409` にすることを避けるため。NOOPの記録とAuditを判定した同じtransactionで書くのは、記録だけを別のtransactionにすると、記録の書込みが失敗したときに成功しなかった要求のAuditが残り、同じkeyの再送でNOOPのAuditが重複しうるためである（§46.1 の5・10 と同じ理由）。7で他の行をlockしないのは、Cartの購入（OfferingをID昇順でlock）や確定のlockの順序と食い違うlockを作らないためである（`SPEC-100` §47）。規則は「他のいずれかと一致すれば可」なので、既存の行どうしの同時の変更では、lockしなくても通貨の混在は増えない。ただし、まだない行は読めないので、販売設定の行を作る初期データの投入と並行すると、投入が既存の値と同じ `currency` で行を作り、本Operationが「他の販売設定がない」と判断して別の `currency` へ変え、両方がcommitして混在しうる。Business APIに販売設定の作成Operationはなく（`SPEC-100` §13.5）、行を作るのは投入だけなので、投入と同じadvisory lockで直列化すれば足りる。投入はadvisory lockを取ってから行を作り、Offeringの行をlockしないので、本Operationがadvisory lock → Offeringの順で取ってもdeadlockの経路はできない。
- 検討した別案: (A) 3を `400` とする案（同じ誤りが、送ったfieldによって `400` と `422` に分かれる点は変わらず、bodyだけでは決まらない判定を入力の誤りとして扱うことになる）。(B) 4で応答の `updated_at` をマイクロ秒にする案（§10 のcanonicalな形式に反する）。(C) 日時をoffset付きや小数秒0〜6桁でも受ける案（保存した値と応答の値が一致しない場合があり、公開情報の管理と形式が分かれる）。(D) 2を `200` のNOOPとする案。(E) 他の販売設定を `FOR SHARE` で読む案（deadlockの経路を作る。また、まだない行の作成は防げない）。(F) 7のadvisory lockを取らず、投入との並行を範囲外とする案（並行した投入が既存の値と同じ `currency` で行を作り、本Operationが他の販売設定のない状態で別の `currency` へ変えると、両方がcommitして混在する）。(G) Eventの行をlockして直列化する案（投入は同じ実行でEventを作る場合があり、lockの対象が決まらない）。いずれも採らなかった。
- 変更しない場合の影響: 実装者が型・statusを決めることになり、Webの契約とTestの期待値が後から変わる。
- 影響を受ける可能性がある仕様書: SPEC-130（§31。表示と再取得の流れは変えない。変更不要）、SPEC-160（Auditは `UCR-160-008` で改訂した）、SPEC-170（Test Case IDは実装のWork Planが割り当てる。本文の変更は不要）。
- 範囲外として残す事項: `API-ADM-KRK-SALES-003`・`API-ADM-GDS-004` にも同じ論点（7の投入との直列化を含む）があるが、それぞれの実装の作業で扱う。初期データの投入（`SPEC-100` §13.5、`DB-SEED-003`）が、offset付きの時刻をUTCに直したときの年（0001〜9999）を検証する規則は、Goods・Karaoke・Eventにもかかわるので、別のUCRで扱う。

### UCR-110-027 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（SPEC-110 v2.34.0、SPEC-160 v2.17.0）で §46.1、§46 の各Operation、§48.3.10、§61 Acceptance 69、`SPEC-160` §36.1・§37・§59 へ反映した（プロジェクト所有者の決定、2026-12-26。`SPEC-000` §8）。新しいerror code・State・Capability・Operation・DB列は追加していない（`409 STATE_CONFLICT`・`400 VALIDATION_FAILED`・`400 MALFORMED_REQUEST`・`415 UNSUPPORTED_MEDIA_TYPE`・`500 INTERNAL_ERROR` は §21 の既存のcodeである）。Auditの列・`audit_event_type`・`audit_result` は `SPEC-160` §32・§33 の既存のallowlistの値だけを使う。`expected_updated_at` の比較と `updated_at` の進め方は、`SPEC-100` `DB-TIM-004` を新設する `UCR-100-007`（別の変更）が定め、本改訂は `SPEC-100` を変えない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §46（`API-ADM-CNT-003`、`005`〜`009`、`011`〜`016`）、§48.3.10、§61、§18.1 `API-IDM-004`（NOOPの記録のtransactionのただし書き）。関連して SPEC-160 §36.1・§37。対象に `API-ADM-CNT-004`・`010`（当該Eventの行だけを返す）を含む。
- 現在の仕様（改訂前）: §46 は、FAQ・Announcementの命令POST（`007`・`008`・`015`、`013`・`014`・`016`）のBodyを定めなかった（`UCR-110-026` が範囲外とした）。PATCH（`006`・`012`）のallowlistに `expected_updated_at` がなく、Conflictの検出対象と「edit可能なstate」が定まらなかった。既に目標stateの要求の「200 existing result」で、行・記録・Auditをどう扱うかが書かれていなかった。`question`・`answer`（`title`・`body`）の長さ・文字の規則、`sort_order` の範囲、空のPATCH、作成の応答の形、作成時の `event_id` の決め方、管理のlist・detailのEventの範囲、一覧のquestion summaryのkeyがなかった。`published_at` を `restore-draft`・`archive`・PATCHで変えるかが書かれていなかった。Announcementのlistのsort `published_at DESC` で `published_at` がNULLの行の位置が定まらなかった（`published_at` は `NULL` 可。`SPEC-100` §13.3）。`SPEC-160` §36.1・§37 の必須Auditは「Public Content publish/archive」だけで、作成・編集・`restore-draft` の扱いがなかった。
- 要求する変更（決定）:
  1. §46.1 を新設し、FAQ・Announcementの管理Operationの共通の規則を置く。各Operationから §46.1 を参照する。
  2. 命令POSTのBodyを `{ expected_updated_at: isoUtc }` のstrict objectとする（必須）。未知のfieldは `400 VALIDATION_FAILED`、JSONでないbodyは `400 MALFORMED_REQUEST`、JSONでないContent-Typeは `415`。bodyの検証はRole + Capabilityの後、照会の前に行う（`UCR-110-026` と同じ）。
  3. PATCHのallowlistに必須の `expected_updated_at` を加え、編集Fieldを1つ以上要求する（なければ `400`）。PATCHできるstateは `DRAFT`・`PUBLISHED`、`ARCHIVED` は `409 STATE_CONFLICT`。PATCHは `state`・`published_at` を変えない。
  4. `expected_updated_at` の比較と `updated_at` の進め方は `SPEC-100` `DB-TIM-004`（`UCR-100-007`）に従う。API側の規則として、初回の要求の判定の順序で照合した不一致は `409 STATE_CONFLICT`（`details: null`）で行を変えず（§46.1 の5のNOOPと §46.1 の4のreplayは照合しない）、wireの `updated_at` と `expected_updated_at` はmillisecond精度（§10）とする。
  5. 同じ `Idempotency-Key` で同じ内容の再送（§18.1 `API-IDM-006` の2のreplay）は、以下の判定に進まず、行を変えず、記録とAuditを新たに書かず、`200` で現在の詳細を返す（`API-IDM-007`。記録の期限内の成功後の再送が、進んだ `updated_at` や後の別の操作によるstateで `409` にならない。同じkeyで同じ内容の同時要求のうち、`API-IDM-009` により先の要求のcommitの後に判定されたものもreplayになる）。初回の要求の命令の判定の順序は、対象がなければ `404`、current stateが目標stateと同じなら、別のkeyによる再送でも `200`（行を変えない、`API-IDM-004` のNOOPの記録を書く、AuditはNOOP）、命令の許可stateでなければ `409 STATE_CONFLICT`、`expected_updated_at` の不一致の `409 STATE_CONFLICT`、遷移の順とする。命令POST・PATCHとも対象の行を `FOR UPDATE` でlockし、lockした行のcurrent stateと `updated_at` で判定する。別のkeyで同時に同じ命令が届いた場合、後の要求はlockの後に既に目標stateなので `200` のNOOPになり、`409` はlockの後に許可しないstate・`ARCHIVED` のPATCH・`expected_updated_at` の不一致になった場合だけである（条件付きUPDATEはlockの下の防御の層として併用してよい）。PATCHは、`404`、`ARCHIVED` の `409`、`expected_updated_at` の不一致の `409`、指定した編集Fieldの値（trim後）がすべて現在と同じなら `200` のNOOP（UPDATEせず `updated_at` を進めず、記録を書き、AuditはNOOP）、それ以外は更新の順とする（プロジェクト所有者の決定、2026-12-26。命令のNOOPと異なり、`expected_updated_at` の照合の後に判定する）。
  6. `publish` は `published_at` をtransactionの時刻へ設定する（再公開でも設定し直す）。`restore-draft`・`archive`・PATCHは `published_at` を変えない。
  7. 項目: FAQの `question` はtrim後1〜200 Unicode code points（`Cc` 禁止）、`answer` はtrim後1〜5000 code points（`Cc` のうち U+000A だけ許可）、Announcementの `title` はtrim後1〜200 code points（`Cc` 禁止）、`body` はtrim後1〜10000 code points（`Cc` のうち U+000A だけ許可）、いずれもwell-formedで、反する値は補正せず `400 VALIDATION_FAILED`。`sort_order`（FAQだけ）は0〜2147483647の整数。作成は `sort_order` を受けず `0`。
  8. 作成は単一の当該Event（`API-PUB-READ-002` と同じ前提）に属させる。Eventが0件なら `409 STATE_CONFLICT`、2件以上なら `500 INTERNAL_ERROR` とし、行・記録・Auditを作らない。管理のlist・detailも当該Eventの行だけを返し、0件は `items: []` / `404`、2件以上は `500`。作成の応答は詳細（`004`・`010`）と同形の `201`、同じkeyのreplayは `200` で同じFAQ・Announcementの現在の詳細（`API-IDM-007`）。
  9. FAQのlist（`003`）のquestion summaryは、keyを `question` とし全文を返す。Announcementのlist（`009`）は、`published_at` がNULLの行を先頭（`NULLS FIRST`）に置き、cursorは `published_at` のNULLの有無を含めて結び付ける。`restore-draft` は `published_at` を保持するので、`DRAFT` でも `published_at` がNULLでない行がありうる。公開APIは `PUBLISHED` だけを返し `published_at` は常に非NULLなので、影響を受けない。
  10. 作成・PATCH・`publish`・`archive`・`restore-draft` はいずれも、同じtransactionで `PRIVILEGED_OPERATION` のAuditを書き（NOOPは `NOOP`、PATCHの `changed_fields` は実際に値が変わったFieldの名前だけ）、失敗時はrollbackする。NOOPの記録（§18.1）は `API-IDM-004` の記録だけを書く最小のtransactionではなく、lockして判定したtransactionでNOOPのAuditとともに書き、Auditが失敗すれば記録も残さない（`API-IDM-004` にただし書きを加え、Acceptance 46・69 に反映する）。`SPEC-160` §34 の必須項目に加え、内容に関わる項目は `target_type=PUBLIC_CONTENT`、`target_ref`、`before_state`・`after_state`、`changed_fields`（名前だけ）、`audit_result` だけとし、本文を写さない（`OBS-AUD-006`）。認可を通った後の `400`・`404`・`409` ではAuditを書かない（authenticated rejection は Capabilityの拒否〔`SPEC-160` §36.3〕を指す）。同じkeyのreplayは新しいAuditを書かない（5）。Eventの更新を §36.1 の対象にするかは本UCRの範囲外（L2-5aの `UCR-110-030`）。`SPEC-160` §36.1・§37 を合わせて改訂する。
  11. §61 に Acceptance 69 として上記を要約する。
- 理由: §54 のstrictな定義と、`UCR-110-026` が残したaction型POSTのBodyを定めるため。管理者が確認した内容と公開される内容の食い違い（他の管理者の直前の変更）と、PATCHの上書き（lost update）を検出するため（`SPEC-130` §34.4、§36.2）。応答を失った後の別keyの再送を `409` にしないため（改訂前の §46 の「`PUBLISHED` replayは200 existing result」など。本改訂で、既に目標stateのNOOP〔§46.1 の5〕と同じkeyのreplay〔4〕に分けた）。Announcementの `published_at` は `NULL` 可で、`DESC` の既定（`NULLS FIRST`）と既存のindexの並びが一致する。Testの期待値（`SPEC-170` §27.1 のContent manage family）を仕様から決めるため。FAQとAnnouncementで同じ規則を1か所に置き、食い違いを防ぐため。
- 検討した別案: 命令POSTのBodyを `{}` とする案（確認と公開の間の変更を検出できない）、`expected_updated_at` を任意とする案（検出がClient次第になる）、PATCHを `DRAFT` のみとする案（誤字の修正のたびに公開ページからFAQが消える）、`published_at` を `restore-draft`・`archive` でNULLに戻す案、初回の `publish` だけ設定する案（再公開で最後に公開した時刻を示せない）、Announcementの `NULLS LAST` とする案（`DESC` の既定とindexの並びに反する）、Auditを `publish`・`archive` だけに限る案。いずれも採らなかった。
- 変更しない場合の影響: 各実装がBody・競合・NOOP・Audit・項目の制約を独自に決め、FAQ・Announcementで管理APIの振る舞いが揃わない。Web（`PG-ADM-019`・`020`）との契約とTestの期待値が後から変わる。
- 影響を受ける可能性がある仕様書: SPEC-100（`DB-TIM-004` は `UCR-100-007` が新設した（`DB-TIM-003` は変えない）。対象の表は `SPEC-110` がBodyに `expected_updated_at` を定めたOperationの表に及ぶため、`app.faq_items`・`app.announcements` も対象になる。本改訂では変えない。`published_at` のCHECKは加えない）、SPEC-160（§36.1・§37・§59。本改訂で反映）、SPEC-130（§34.4・§35・§36。`expected_updated_at` を送る。変更不要）、SPEC-140（`SEC-API-012`。変更不要）、SPEC-170（§27.1。本文の変更は不要で、Test Case IDは実装のWork Planが割り当てる）、SPEC-030（§8.2。変更不要）。
- 範囲外として残す事項: 実装とそのTest、`published_at` のCHECK（別の `SPEC-100` 改訂が要る）、`expected_updated_at` の比較の適用範囲（Event・Logo・Goods・販売設定。`UCR-100-007`）。

### UCR-110-029 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.30.0）で §26（表の「主なResponse」とTrace）、§26.1 の冒頭（Karaokeは §26.3 が定めることの参照）、§26.3（新設。`API-PUB-KRK-001`〜`006`、`API-PUB-006`〜`009`）、§27（`unavailable_reason` の列挙への `SALES_NOT_STARTED` の追加と §26.3 の参照）、§61 Acceptance 67へ反映した（プロジェクト所有者の決定、2026-12-26。`SPEC-000` §8）。新しいerror code・State・Capability・Operation・DB列は追加していない（`SALES_NOT_STARTED` は `API-PUR-ELG-001`・`API-PUB-005` の既存のreasonである）。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §26、§26.1 の冒頭、§26.3（新設）、§27、§61。§26.1・§26.2 の各Rule、`API-PUR-ELG-001`、`API-PUR-KRK-001` の本文は変更しない。
- 現在の仕様（改訂前）: §26 は `API-PUB-006`〜`009` を「Karaoke sales guide」「1-hour buckets」「slots」「Slot detail / availability」とするだけで、§26.1 はKaraokeの応答を対象外としていた。§27 はSlot 1件の形、公開しない情報、bucketの集約の基準と取得失敗、購入Operationがないreleaseの `SALES_STOPPED` だけを定めていた。販売案内の応答、bucketの形、Path `{date}` の形式と検証、Slotのない日の応答、Slot一覧の順序、Slot詳細の形とNot found、EventとKaraoke Sales Configurationの件数の扱い、販売開始前の表し方（§27 の列挙に `SALES_NOT_STARTED` がなかった）、判定順と判定時刻、失敗のcodeが定まっていなかった。`SPEC-090` §32 はこれらを本書に委ねている。
- 要求する変更（決定）:
  1. §26.1 の共通規則（`API-PUB-READ-001`・`002`・`004`・`006`）を4 Operationに適用する。Eventまたは当該EventのKaraoke Sales Configurationが0件（`SPEC-180` `INF-SEED-006` の保留を含む）なら、単一resourceの `006`・`009` は `404`、一覧の `007`・`008` は `items: []`、いずれかが2件以上なら4 Operationとも `500`。
  2. Karaoke Sales ConfigurationとExclusive ScopeはPublication Stateを持たないため、当該EventのSlotを `state` によらず公開対象とし、`state` は販売状態で表す。
  3. Slotの業務日とhourは `usage_start` の `Asia/Tokyo` で1つだけに分類する。`{date}` は実在する暦日（年0001〜9999）だけを受け、それ以外は照会前に `400`。Slotのない業務日は `200` の `items: []`。販売対象日は当該Eventの全Slot（全 `state`、過去を含む）の業務日の重複のない昇順。
  4. 販売案内（`006`）の販売状態は `API-PUB-005`・`API-PUB-GDS-003` と同じ順（開始前 → 終了 → 停止・未登録）とする。
  5. Slotの販売状態は、§27 の既存の規則（購入Operationがないreleaseでは `HELD`・`SOLD` 以外を販売設定によらず `SALES_STOPPED`）を変えず、`HELD` → `SOLD` → Slotの停止・未登録 → 開始前 → 終了 → `SUSPENDED` → 支払時間不足（`usage_end - 30分`）の順とする。販売開始前を区別するため、§27 の列挙に既存のreason `SALES_NOT_STARTED` を加える。判定時刻は行を読む同じSQL文の `statement_timestamp()`。`HELD` はSlotの `state` で判定する。
  6. 応答の形: `006` は販売設定の名前・価格・販売期間・`purchase_limit`・標準の利用分数と整備分数・販売状態・販売対象日。`007` は `{ hour, total_count, available_count }` をSlotのあるhourだけ。`008` は §27 の形を `usage_start ASC, public_ref ASC` で全件。`009` は §27 の形に価格と `purchase_limit` を加える。Exclusive Scope、Slotの `state`・`cycle_end` は返さない。判定・分類に使う値が有限の時刻でないか列挙にない場合は、応答に含まれるかどうかによらず `503 TEMPORARY_UNAVAILABLE` とする（`API-PUB-READ-006` の延長。レビューの指摘を受けた利用者の決定、2026-12-26）。`usage_start` が非有限、または業務日が年0001〜9999の範囲外のSlot（業務日を決められないSlot）はどの業務日にも分類せず、当該Eventに1件でもあれば `006` と、指定の業務日によらず `007`・`008` を `503` とする（当該Slotの `009` も `503`。PR #177 のレビューの指摘への対応、2026-12-27）。EventとKaraoke Sales Configurationの件数の判定はSlotの照会より先に行う。
  7. `SPEC-090` §9.2 の4（overlap）は排他制約で常に成立するため評価せず、7（販売隔離）は公開readでは評価しない。`API-PUR-KRK-001` をroute registryに登録する変更は、7の評価を、購入開始と本節の公開読取（Slotの販売状態と `available_count`）の両方について、同じ変更か先行する変更で定める。
- 検討した別案: 販売設定が0件のとき `006` を `200` のnullableな形（例: `{ sales: null }`）で返す案（§19 のdataをOperationごとにnullableにする前例になる。単一resourceの `001`・`004`・`011` の `404` と揃えた）。2件以上を `503 TEMPORARY_UNAVAILABLE` とする案（再試行で直らない前提の破れであり、Eventの2件以上と揃えた）。Slotの判定で販売期間を未登録より先にする案（§27 の「販売設定の現在値によらず」の書き換えになる）。販売開始前を `SALES_STOPPED` で表す案（`SPEC-050` §13.1 の開始前と停止の区別をSlotで失う）。SlotにExclusive ScopeのPublic Referenceと名前を返す案（`PG-KRK-002`・`003` の表示項目になく、§55 の最小化に従って返さない。必要になればfieldの追加で足せる）。Slotの生の `state` を返す案。bucketのhourを開始のinstantで返す案、24 hourをすべて返す案（Slotのないhourを「空き0」と読ませるおそれ）。販売対象日を未来のSlotや `AVAILABLE` のSlotがある日に限る案（今のreleaseでは空になり「対象日なし」に見える）。§9.2 の7をConsistency Review Caseから評価する案（新しいgrantとreasonの意味づけが要る）。日付で絞る `007`・`008` で当該Eventの全Slotの値を毎回検証する案（業務日を決められないSlotに限れば指定日の結果を決められ、他の日のSlotの `usage_end`・`state` の不正で無関係な日まで失敗させない）。いずれも採らなかった。
- 理由: 応答の形がないと、実装は §16 / `SPEC-190` `DEV-API-003` のZod応答schemaを仕様なしに決めることになり、Web（`PG-KRK-001`〜`003`）が接続先の形を決められない。応答fieldはDB列（`SPEC-100` §15.2・§28）から管理専用の列と占有の情報を除いたもので、§55 の範囲に収まる。§27 の既存の規則と `API-PUB-005`・`API-PUB-GDS-003` の語彙を使い、新しいreasonを作らない。
- 変更しない場合の影響: `API-PUB-006`〜`009` を実装・試験できない（期待値を仕様から導けない）。`UCR-RELSCOPE-001` の「Karaokeの枠が見えて、すべて購入できない」（`SPEC-200` §48）の根拠になるAPIの契約がなく、`SPEC-170` `TST-SEED-001` (3) の `006`・`008` の確認ができない。
- 影響を受ける可能性がある仕様書: SPEC-170（§27.2 に `TST-API-011` を同じ改訂で追加）、SPEC-090（§9・§32。変更不要。§9.2 の7の扱いは本UCRが `API-PUR-KRK-001` の前提として記録した）、SPEC-050（§13.1〜13.3。変更不要。前後の販売対象日はWebが `006` の `sale_dates` から求める）、SPEC-180（`INF-SEED-006`。変更不要）、SPEC-100（変更不要）、SPEC-140（変更不要）、SPEC-200（`ACC-BIZ-010`・`014`。変更不要）。

### UCR-100-007 — INCORPORATED（SPEC-100起票）

- **Status:** `INCORPORATED`（本改訂 v2.31.0、`SPEC-100` v2.14.0）。§10 に、responseの絶対時刻をmillisecondへ切り捨てて表すこと、`expected_updated_at` を §10 のcanonical形式だけで受けること、millisecondへ切り捨てた `updated_at` と照合すること、その表の行の `updated_at` がどの更新でもmillisecondの表記で前値より必ず進むことを加え、§61 Acceptance 68を追加した。§47.1 の「`updated_at` は必ず前値より進め」は `SPEC-100` `DB-TIM-004` で満たされるので本文を変えていない。新しいerror code・state・Capability・Operationは追加していない。要求・理由・検討した別案・範囲外の事項は `SPEC-100` §70 `UCR-100-007` に記録した。

### UCR-110-030 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（SPEC-110 v2.37.0、SPEC-160 v2.19.0）で §46 の `API-ADM-CNT-001`・`002`、§46.1 の10（Eventの §36.1 の扱いの文）、§18.1 `API-IDM-004` のただし書きと §61 Acceptance 46（EventのPATCHのNOOPを、判定したtransactionで記録とAuditを書くOperationに加える）、§61 Acceptance 73、`SPEC-160` §36.1・§37 へ反映した（プロジェクト所有者の決定、2026-12-27。`SPEC-000` §8）。新しいerror code・State・Capability・Operation・DB列は追加していない（`404 RESOURCE_NOT_FOUND`・`409 STATE_CONFLICT`・`422 DOMAIN_RULE_VIOLATION`・`400 VALIDATION_FAILED` は §21 の既存のcodeである）。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §46（`API-ADM-CNT-001`、`API-ADM-CNT-002`）、§61。関連して `SPEC-160` §36.1（Local high-risk mutationの一覧）と §37 の表のEventの行。§46.1 は10のEventの §36.1 の扱いの文（改訂前は本UCRに委ねていた）だけを変える。§41 `API-ADM-READ-004` は変更しない。
- 現在の仕様（改訂前）: `API-ADM-CNT-001`・`002` は、Eventが0件の場合の応答（§41 `API-ADM-READ-004` の2は「各Operationの規定に従う」とし、本節に規定がない）、body fieldの型（nullable、空文字列、時刻の形式、文字列の条件）、編集fieldのないbody、body片方と現在値を合わせた期間の違反、`expected_updated_at` を省略した場合と同時要求の扱い、実際の変更がないbody、同じ `Idempotency-Key` の再送の判定順を定めない。`SPEC-160` §36.1 の一覧はFAQ・AnnouncementとSponsor Logoを挙げ、Eventの公開情報の更新を挙げない。
- 要求する変更（決定）:
  1. `API-ADM-CNT-001`・`002` も §26.1 `API-PUB-READ-002` の当該Eventを使う。Eventが0件なら `404 RESOURCE_NOT_FOUND`（PATCHはどの行も変えず、replay記録もAuditも残さない）。保存値が応答schemaを満たさない場合とEventが2件以上の場合は、§46 冒頭のとおり §41 `API-ADM-READ-004` に従う。
  2. `API-ADM-CNT-002` のbody: `name` は空でない文字列（nullは不可、trimしない。`SPEC-100` §13.1、`DB-SEED-003` と同じ）。他の7 fieldは文字列またはnull（nullは未設定へ戻す。空文字列はそのまま保存し、nullへ変換しない）。文字列はlone surrogateとU+0000を含まない（`400`）。`starts_at`・`ends_at`・`expected_updated_at` は §10 の形式（`YYYY-MM-DDTHH:mm:ss.sssZ`）だけを受ける（`400`）。`starts_at`・`ends_at` の年0000は保存できないので `400` とする（`expected_updated_at` の年0000は、照合が一致しないので `409`）。`expected_updated_at` は省略できるがnullは不可。編集fieldが1つもないbodyは `400`（§46.1 のFAQ・AnnouncementのPATCHと同じ）。
  3. body片方と現在値を合わせて `starts_at >= ends_at` になる場合は `422 DOMAIN_RULE_VIOLATION` とし、何も変えない（`ck_events_period` は最後の防御）。
  4. `API-ADM-CNT-002` は対象のEvent行を `FOR UPDATE` でlockし、lockした行で判定する。`expected_updated_at` があれば `SPEC-100` `DB-TIM-004`（`UCR-100-007`）と §10 に従って照合し、不一致は `409 STATE_CONFLICT`（同時の要求は、後の要求がlockを待った後の照合で検出する）。省略した場合は照合せず、lockで直列化した後勝ちとし、`409` にしない。更新時の `updated_at` の進め方は `SPEC-100` `DB-TIM-004` に従う。
  5. 指定した値がすべて現在値と同じ場合は、`expected_updated_at` の照合の後、更新せず（`updated_at` を進めない）、Audit `NOOP` とreplay記録を残して `200` で現在のEventを返す。
  6. 同じ `Idempotency-Key`・同じ内容の再送（§18.1 `API-IDM-006` の2）は、`expected_updated_at`・期間・NOOPの判定に進まず、行を変えず、記録とAuditを新たに書かず、`200` で現在のEventを返す（§46.1 と同じ）。
  7. Eventの更新（NOOPを含む）のAudit（changed field names、event ref、result）は更新と同じtransactionで書き、Auditが書けなければ更新ごとrollbackして成功を返さない（`SPEC-160` §36.1 の一覧にEventの公開情報の更新〔`API-ADM-CNT-002`〕を加える）。認可を通った後の `400`・`404`・`409`（§46.1 と同じ）と `422` ではAuditを書かない。
- 検討した別案: (A) Eventが0件を `503 TEMPORARY_UNAVAILABLE` とする案（Eventの不在は再試行で直らず、更新対象そのものがないので §50 の `RESOURCE_NOT_FOUND` が意味に合う。作成の `005`・`011` の `409` とは前提が異なる）。(B) lockせずに読み、UPDATEのWHEREに読んだ `updated_at` を入れて0行なら `409` とする案（FAQ・Announcement〔§46.1〕とSponsor Logo〔§47.1〕は行を `FOR UPDATE` でlockして判定するので、4つの資源で判定の方法がそろわない）。(C) Eventの更新を §36.1 の対象にせず、Auditの書込みの失敗では更新を取り消さない案（FAQ・Announcement・Sponsor Logoの更新と扱いが異なり、Eventの更新だけAuditの喪失を許すことになる）。
- 理由: 応答とbodyの型がないと、実装がZod schemaとHTTP statusを仕様なしに決めることになり（§16、`SPEC-190` `DEV-AI-002`）、Web（`PG-ADM-018`）が入力と競合の扱いを決められない。0件を誤ると、存在しないEventを推測で返す（`BR-EVT-001`）。23514をそのまま `500` にすると、正しい入力の組合せの誤りがserver障害に見える（§50）。§36.1 に名指しがないと、Eventの更新だけAuditの喪失を許すと読める。
- 変更しない場合の影響: Eventの管理APIだけが §46.1 のFAQ・Announcementと異なる判断で実装され、Content mutationの間で `404`・`409`・`422`・`400` の使い分け、lock、NOOP・replay、Auditの失敗の扱いがばらつく。
- 影響を受ける可能性がある仕様書: SPEC-160（§36.1・§37。本改訂で変更）、SPEC-130（§34.4）、SPEC-170（§27.1。TCの追加）。

### UCR-110-031 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（SPEC-110 v2.33.0、SPEC-160 v2.16.0）で §41 `API-ADM-READ-004`（新設）、§46 の冒頭、§47.1 の「Concurrency / failure」、§61 Acceptance 70、`SPEC-160` §37・§59 の78へ反映した（プロジェクト所有者の決定、2026-12-27。`SPEC-000` §8）。新しいerror code・State・Capability・Operation・DB列は追加していない（`500 INTERNAL_ERROR` は §21 の既存のcodeである）。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §41、§46 の冒頭、§47.1、§61。関連して SPEC-160 §37・§59。§26.1 `API-PUB-READ-006`（公開readの `503`）と §46 の各Operationの本文は変更しない。
- 現在の仕様（改訂前）: 公開readは、DBから読んだ行が応答schemaを満たさない場合を `503 TEMPORARY_UNAVAILABLE`、Eventが2件以上の場合を `500 INTERNAL_ERROR` と定めていた（`API-PUB-READ-002`・`006`）。Public Contentの管理Operation（`API-ADM-CNT-001`〜`021`）には、保存値が応答schemaを満たさない場合の扱いと、何を「満たさない」とするかの定めがなかった。Event（`API-ADM-CNT-001`・`002`）とSponsor Logo（§47.1）には、Eventが2件以上の場合の扱いもなかった（FAQ・Announcementは `UCR-110-027` が定める）。DB制約はFAQ・Announcementでは `state` のCHECKだけであり、本文の長さ・`Cc` などはDBが保証しない。L2-5の実装（Event、FAQ、Announcement、Sponsor Logoの4つの作業）が、それぞれのstatusと検査の範囲を決めることになり、同じ不整合への応答が資源ごとに異なるおそれがあった。
- 要求する変更（決定）:
  1. 管理Operationは、DBから読んだ行が応答schemaを満たさない場合、応答全体を `500 INTERNAL_ERROR`（`retryable: false`、`details: null`）とする。行を推測値で補わず、黙って除外もしない。replayで返す現在の詳細も同じとする。
  2. 応答schemaは形と不変条件（型、nullable、Public Referenceの §9 の形式、`state` の値、時刻、`PUBLISHED` の `published_at`、`sort_order` の範囲、Sponsor LogoのURLの形式）だけを検査し、書込みの規則（本文・名称・URLの長さ、`Cc`、前後の空白、許可origin）は検査しない。
  3. Eventが2件以上の場合は、Eventを読む `001`・`002`、当該Eventに行を作る `005`・`011`・`019`、当該Eventの行だけを返すlist・detail（`003`・`004`・`009`・`010`・`017`・`018`）を `500` とする。参照で行を指定するPATCH・命令はEventの件数を判定しない。
  4. mutationは返す詳細をcommitの前に検査し、満たさなければrollbackして行の変更・Transport Idempotencyの記録・Auditを残さない。別のtransactionでもAuditを書かない（`SPEC-160` §37 のimportant failureとして扱わない）。
- 検討した別案: (A) 公開readと同じ `503 TEMPORARY_UNAVAILABLE` とする案（Retryableが `Yes` で、管理画面が再読込を促しても直らない）。(B) schemaを満たさない行を `503`、Eventの2件以上を `500` と、公開readの組合せをそのまま写す案（同じ保存値の不整合を2つのcodeで表す）。(C) mutationの応答をcommitの後に検査する案（変更とAuditがDBに残るのにClientには失敗と見え、応答とDBの状態が食い違う）。(D) mutationの応答を規定せず読取りだけを定める案（資源ごとに応答が分かれ、揃える目的に反する）。(E) 書込みの規則（長さ・`Cc`・許可origin）も応答schemaで検査する案（規則に反する行が1件でもあると一覧全体が `500` になり、管理画面から対象の行を見つけてPATCHで直せなくなる）。(F) 参照で行を指定するPATCH・命令でもEventの件数を判定する案（参照で行が一意に決まり、`UCR-110-027` の範囲より広がる）。(G) rollbackの後に別のtransactionで `FAILED` のAuditを書く案（変更が起きていない操作の記録のために書込みの経路と、その失敗の扱いが新たに要る）。(H) 規則を `UCR-110-027`（FAQ・Announcement）へ足す案（対象をEvent・Sponsor Logoへ広げることになり、Eventの管理の作業（L2-5a）が予定するUCRと範囲が重なる）。いずれも採らなかった。参考: 既存の管理read（`API-ADM-ROL-001`）と共通の応答検査の実装も `500` を返している。
- 理由: 保存値が応答schemaを満たさないことは、Clientの再試行で直らない内部の不整合であり、§21 の「予期しない内部失敗」と `SPEC-190` `DEV-API-003`（主要success responseをZodでvalidateする）に当たる。購入開始で規則に反して保存された値を見つけた場合（`UCR-030-002`・`005`・`006`）とも同じ `500` で揃い、`retryable: false` は §29 の `500` の書き方と同じである。検査を形と不変条件に限るのは、公開readの応答schemaと同じ考え方であり、書込みの規則に反する保存値を管理者が確認して直せるようにするためである。PostgreSQLの `text` はlone surrogateとU+0000を保存できないため、これらは読取りでは起きない。mutationをcommitの前に検査すれば、応答とDBの状態が一致し、失敗と報告した変更が残らない。公開readの `503` は顧客向けの再試行を前提とした既存の決定であり、本変更の対象外とした。
- 変更しない場合の影響: 管理Operationごとに同じ不整合へのstatusと検査の範囲が異なり（L2-5の実装で `500` と `503` が混在しうる）、管理画面の表示とtestの期待値を仕様から導けない。EventとSponsor LogoのEventが2件以上の場合の応答が仕様にないまま実装される。
- 影響を受ける可能性がある仕様書: SPEC-160（§37 に、本規則の `500` をimportant failureとして扱わずAuditを書かないことを、§59 に78を同じ改訂で追加）、SPEC-130（§57 のerror表の `500` の表示。変更不要）、SPEC-140（`SEC-WEB-026`。変更不要）、SPEC-170（Testの期待値は実装のWork PlanがTest Case IDを割り当てる。本文の変更は不要）、SPEC-190（`DEV-API-003`。変更不要）。
- 範囲外として残す事項: Event（`API-ADM-CNT-001`・`002`）とSponsor LogoでEventが0件の場合の扱い（それぞれの規定に委ね、必要なら別のUCRで扱う）。Public Content以外の管理Operationの保存値の不整合（§21 の `500` の一般の扱いのまま。必要になれば同じ規則を広げる）。

### UCR-110-032 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（SPEC-110 v2.41.0、SPEC-160 v2.20.0）で §47.1（Fields、Input、Event、Create、PATCH、Ordering、NOOP、Allowed origin setting、`published_at`、DB / Audit）、§18.1 `API-IDM-004`（NOOPの記録のtransactionのただし書き）、§61 Acceptance 46・74、`SPEC-160` §37・§59 の80へ反映した（プロジェクト所有者の決定、2026-12-29。`SPEC-000` §8）。新しいerror code・State・Capability・Operation・DB列は追加していない（`400 VALIDATION_FAILED`・`404 RESOURCE_NOT_FOUND`・`409 STATE_CONFLICT`・`409 IDEMPOTENCY_KEY_REUSED`・`422 DOMAIN_RULE_VIOLATION`・`503 TEMPORARY_UNAVAILABLE`・`500 INTERNAL_ERROR` は §21 の既存のcodeである）。Auditの列・`audit_event_type`・`audit_result` は `SPEC-160` §32・§33 の既存のallowlistの値だけを使う。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §47.1（`API-ADM-CNT-017`〜`021`）、§18.1 `API-IDM-004`、§61。関連して `SPEC-160` §37 の表のSponsor Logoの行と §59。§41 `API-ADM-READ-004`、§46.1、`SPEC-140` `SEC-WEB-026`、`SPEC-180` §13.2、`SPEC-100` は変更しない。
- 現在の仕様（改訂前）: §47.1 は、表示名の「trim後1〜200 Unicode code points、`Cc` 禁止」、URLの「1〜2048 code pointsのHTTPS URL」、`link_url` の省略（「createでnull／PATCHで変更なし」）、`expected_updated_at` 不一致と禁止遷移の `409`、許可origin外の `422`、replayの「元の結果へ収束」、公開時の再検証と `published_at` の設定、mutationとAuditの同一transactionを定めていた。一方、FAQ・Announcementについて `UCR-110-027`（§46.1）が定めた次の事項は、Sponsor Logoには定めがなかった（§46.1 の適用範囲はFAQ・Announcementだけである）。trim後の値を保存するか、well-formedでない文字列（lone surrogate）の扱い、URLの前後の空白の扱い、PATCHの `null`、管理のlist・detailと作成でEventが0件の場合（`UCR-110-031` が範囲外とした）、判定の順序、指定した値がすべて現在と同じPATCH（NOOP）の扱いとその記録・Auditのtransaction（`API-IDM-004` のただし書きはFAQ・Announcementだけ）、current stateが既に目標stateの `publication`、`PUBLISH` の再検証が何を検査するか、同じkeyのreplayで何を判定しないか、許可originの設定が不正な場合のstatus、`UNPUBLISH`・`ARCHIVE`・`RESTORE_DRAFT` とPATCHでの `published_at`、Auditの `before_state`・`after_state`・`changed_fields`・`audit_result`、認可を通った後の拒否でAuditを書くか（`SPEC-160` §37 はSponsor Logoの「authenticated rejection」の範囲を絞っていない）。
- 要求する変更（決定）:
  1. 項目: `display_name`・`image_url`・`link_url`（`null` でない場合）は、前後の空白をECMAScript `String.prototype.trim()` 相当で除いてから検証し、trim後の値を保存する。いずれもwell-formed（lone surrogateを含まない）に限る。`display_name` はtrim後1〜200 code pointsで `Cc` を含まない。URLはtrim後1〜2048 code pointsで `SEC-WEB-026` のabsolute HTTPS URLとする。反する値（空白だけの値を含む）は補正せず `400 VALIDATION_FAILED` とし、空白だけの `link_url` を `null` に変えない。`sort_order` は0〜2147483647の整数。request digestのbodyは検証・trim後の値とする。bodyの検証はRole + Capabilityの後、照会の前に行い、bodyの誤りは段階3を記録しない（§46.1 の1と同じ）。
  2. PATCHの `null` は `link_url` だけを受け付けて `NULL` にし、他の編集Fieldの `null` と、編集Fieldのない要求は `400` とする。PATCHは `state`・`published_at` を変えない。
  3. 管理のlist（`017`）・detail（`018`）は当該Eventの行だけを返し、Eventが0件なら `items: []`・`404` とする。作成（`019`）はEventが0件なら `409 STATE_CONFLICT` とし、行・記録・Auditを作らない（2件以上は §41 `API-ADM-READ-004`）。省略した `link_url` は `null`、`sort_order` は `0` とする。`020`・`021` はEventの件数を判定しない。
  4. 同じkeyで同じ内容の再送（`API-IDM-006` の2）は、Eventの件数、current state、`expected_updated_at`、許可origin、NOOPを判定せず、行を変えず、記録とAuditを新たに書かず、`200` で記録が参照するLogoの現在の詳細を返す（§46.1 の4と同じ）。返す詳細は §41 `API-ADM-READ-004` で検査する。同じkeyで別の内容は判定せず `409 IDEMPOTENCY_KEY_REUSED`。初回の `020`・`021` は行を `FOR UPDATE` でlockして判定する。
  5. 初回の `020` は、`404`、`ARCHIVED` の `409`、`expected_updated_at` の不一致の `409`、Bodyに `image_url` があれば値が現在と同じでも許可originと照合（外れは `422`）、指定した編集Fieldの値（trim後）がすべて現在と同じならNOOP、更新の順に判定する。NOOPはUPDATEせず `updated_at` を進めず `200` で現在の詳細を返し、記録は `API-IDM-004` の最小のtransactionではなく、lockして判定したtransactionで `NOOP` のAuditとともに書く（`API-IDM-004` のただし書きと Acceptance 46 に加える）。
  6. 初回の `021` は、`404`、許可しないcurrent stateの `409`（既に目標stateの場合を含み、別のkeyでも `409`。NOOPはない）、`expected_updated_at` の不一致の `409`、`PUBLISH` の再検証（保存値をtrimせずに1の規則で検査し、`image_url` のoriginを現在の許可originと照合する。反すれば `422`）、遷移の順に判定する。
  7. 許可originの照合が要る要求（`019`、`image_url` を含む `020`、`PUBLISH` の `021`）は、許可originの設定（`SPEC-180` §13.2）が不正なら `503 TEMPORARY_UNAVAILABLE` とし、行・記録・Auditを残さない。空の設定は正しい設定で、どの画像も `422`。照合が要らない要求は設定の不正によらず処理する。`link_url` は許可originと照合しない。
  8. `PUBLISH` は遷移のたびに `published_at` をtransactionの時刻へ設定し直す。`UNPUBLISH`・`ARCHIVE`・`RESTORE_DRAFT` とPATCHは `published_at` を変えない（§46.1 の6と同じ）。
  9. Audit: `target_type=PUBLIC_CONTENT`、`target_ref=logo_ref`、`before_state`・`after_state`（`019` は `before_state` なし・`DRAFT`、`020` は当該行のstate、`021` は遷移の前後）、`changed_fields`（`019` は4つの編集Field、`020` は実際に値が変わったFieldだけ、`021` は `state`、`PUBLISH` は `state` と `published_at`。NOOPは空）、`audit_result`（`COMMITTED`、`020` のNOOPは `NOOP`）、`safe_change_summary` は `{}`。名称・URL・Idempotency-Key・`expected_updated_at` の値を写さない。NOOPのAuditの書込みが失敗した場合も記録ごとrollbackする。authenticated rejectionはCapabilityの拒否（`SPEC-160` §36.3）を指し、認可を通った後の `400`・`404`・`409`・`422`・`503` ではAuditを書かない。同じkeyのreplayは新しいAuditを書かない。`SPEC-160` §37 のSponsor Logoの行と §59 を合わせて改訂する。
  10. §61 に Acceptance 74 として上記を要約する。
- 理由: Sponsor Logoの管理APIの振る舞いを仕様から導けるようにし、Web（`SPEC-130` `PG-ADM-027`）とTest（`SPEC-170` `TC-API-006-003`〜`006`）の期待値を決めるため。FAQ・Announcementと同じ考え方（trim後の保存、lone surrogateの `400`、replayで判定しない、PATCHのNOOPとその記録、Capabilityの拒否だけのAudit、`published_at` の保持）をSponsor Logoにも適用し、同じ管理画面での挙動を揃える。URLもtrimするのは、表示名と同じ扱いにして、貼り付けた値の前後の空白で保存できない事態を避けるためであり、trim後の値を検証して保存するので、保存値・検証した値・Browserが使う値は一致する。PostgreSQLの `text` はlone surrogateを表せないため、APIで拒否して黙った置き換えを防ぐ。PATCHで許可originの照合をNOOPの判定より先にするのは、入力の違反をNOOPで隠さないためである。`DB-TIM-004` の「行をUPDATEしない場合は `updated_at` を進めない」とNOOPが整合する。`publication` で既に目標stateの要求を `409` とするのは、§47.1 の許可遷移（`PUBLISH` は `DRAFT→PUBLISHED` のみなど）のとおりで、`PUBLISH` の再検証を省く経路を作らないためである。`PUBLISH` の再検証で保存値をtrimしないのは、APIの書込みは常にtrim後の値を保存するので、前後に空白のある保存値はAPIの外での書込みであり、そのまま公開すると表示に空白が残るためである。許可originの設定の不正は入力の違反ではなく環境の欠陥なので、`API-PUB-012` と同じくfail closedの `503` とする。
- 検討した別案: (A) URLをtrimせず、前後に空白のある値を `400` とする案（本文の文言に近く、送った値と保存値が一致するが、管理者が貼り付けた値の前後の空白で保存できず、表示名と扱いが分かれる。プロジェクト所有者は採らなかった）。(B) 許可originの照合をNOOPの判定の後にする案（同じ値を送ったPATCHが許可originの変更の後でも `200` になり、入力の違反をNOOPで隠す）。(C) 値が変わらないPATCHでも常にUPDATEして `updated_at` を進める案（保存を押しただけで他の管理者の画面を `409` にする）。(D) 作成時のEvent 0件を `422` または `503` とする案（FAQ・Announcementの `409` と分かれる）。(E) 認可後の `409`・`422` にもAuditを書く案（業務の変更がなく、結果は応答とlogで分かる）。(F) `publication` で既に目標stateの要求を §46.1 の5(a) と同じ `200` のNOOPとする案（§47.1 の許可遷移を書き換えることになり、`PUBLISH` の再検証も行われない。Sponsor Logoは `UNPUBLISH` を別のactionとして持ち、FAQ・Announcementの命令と意味が異なる）。(G) 許可originの設定の不正を `422` とする案（環境の欠陥を管理者の入力の誤りに見せる）。(H) `PUBLISH` の再検証で保存値をtrimしてから検査する案（前後に空白のある保存値がそのまま公開される）。(I) §46.1 を拡張してSponsor Logoを含める案（命令のBody、NOOP、`sort_order`、URL、許可originなどSponsor Logoだけの規則が多く、§46.1 の各項に例外が要る）。いずれも採らなかった。
- 変更しない場合の影響: Sponsor Logoの作成・編集・公開状態の変更の振る舞いが実装の計画だけで決まり、仕様から期待値を導けない。FAQ・Announcementと同じ管理画面で、同じ操作の結果が資源によって食い違いうる。`SPEC-160` §37 の文言のままでは、Sponsor Logoの認可後の拒否にAuditがないことが仕様違反に見える。
- 影響を受ける可能性がある仕様書: SPEC-160（§37 のSponsor Logoの行、§59 の80。本改訂で反映。§36.1 は既にSponsor Logoを含む）、SPEC-140（`SEC-WEB-026`、CSPの `img-src`。変更不要）、SPEC-180（§13.2 `SPONSOR_IMAGE_ALLOWED_ORIGINS`。変更不要）、SPEC-100（`DB-SAL-002`・`DB-TIM-004`・`DB-IDM-002`。変更不要）、SPEC-130（`PG-ADM-027`・§57。変更不要。管理画面はtrim前の値を送ってよい）、SPEC-170（`TC-API-006-003`〜`006`。本文の変更は不要で、Test Case IDは実装のWork Planが割り当てる）、SPEC-200（`ACC-BIZ-028`。変更不要）。
- 範囲外として残す事項: 実装とそのTest。Idempotency-Keyの `400` と段階3の前後（`API-IDM-011` の4のとおりOperationごとの実装に委ねる）。Eventの更新（`API-ADM-CNT-002`）のNOOPを `API-IDM-004` のただし書きに含めるか（`UCR-110-030` の範囲）。APIとCSPの許可originの設定revisionの照合（`SEC-WEB-026`・`SPEC-180` §13.2 の既存の要求のまま）。Auditの書込みの失敗の観測（`SPEC-160` §36・§42 の既存の要求のまま）。

### UCR-110-033 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.42.0）で §13.1（新設）、§21 の `MALFORMED_REQUEST` の行、§61 Acceptance 76へ反映した（プロジェクト所有者の決定、2026-12-29。`SPEC-000` §8。Issue #201）。新しいerror code・State・Capability・Operation・DB列は追加していない（`400 MALFORMED_REQUEST` は §21 の既存のcodeである）。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §13（§13.1 を新設）、§21、§61。`SPEC-140` `SEC-API-015`（malformed JSONをBusiness inputとして処理しない）と `SEC-API-022`（§21 を参照する）は、本改訂と矛盾せず、変更を要しない。
- 現在の仕様（改訂前）: §21 の `MALFORMED_REQUEST` は「JSON / syntax」とだけ定め、JSONのbodyがUTF-8として正しくないbyte列（不正な先頭byte、途中で切れた多byte文字、overlong表現、surrogateのUTF-8表現 `ED A0 80` など）を含む場合を定めていなかった。`UCR-030-001` と Issue #64 は、この扱いを「API全体の契約」として範囲外にしていた。先頭のBOMの扱いも定めていなかった。実装は、不正なbyte列をU+FFFDへ置き換えた文字列をJSONとして解析し、置き換えた値がbodyのZod検証を通れば成功として保存していた（Pull Request #200 のレビューで検出）。
- 要求する変更（決定）:
  1. canonical JSON Operationのbodyは、WHATWG EncodingのUTF-8 decoderをerror mode `fatal` で使ってdecodeし、失敗したbodyを `400 MALFORMED_REQUEST` とする。U+FFFDへの置き換えや該当byteの除去で補正して受け付けない。
  2. 先頭のBOM 1つは読み飛ばして受け付ける。2つ目以降のBOMはJSONの空白ではないため `400 MALFORMED_REQUEST` とする。改訂前の実装（`Request.text()`、Node.js 24）は先頭のBOMを2つまで除いて受け付けていたため、BOMを2つ付けたbodyは本改訂から `400` になる。JSONの文字列の中のU+FEFFは通常の文字であり、本規則の対象ではない。
  3. 判定の順序（`413` → `415` → `400 MALFORMED_REQUEST` → `400 VALIDATION_FAILED`）と、拒否した要求がDomain state・Transport Idempotencyの記録・Auditを変えないことは、既存の `MALFORMED_REQUEST` と同じとする。
  4. JSONのescapeで表したlone surrogate（`UCR-030-001`、Issue #64）、Webhook（§32、`SPEC-120`）、Neon Authへのproxyは対象外とする。
- 検討した別案: (A) BOMを付けたbodyも `400 MALFORMED_REQUEST` とする案（RFC 8259 §8.1 は送り手にBOMを付けないことを求めるが、受け手が無視することも許す。改訂前に受け付けていた要求が新たに `400` になり、ログインの識別子の読み取り〔`SPEC-140` `SEC-ABU-024`〕の実装が先頭のBOM 1つを読み飛ばすことと扱いが分かれるため、採らなかった）。(B) 置き換えたまま受け付け、各OperationのZodでU+FFFDを拒否する案（利用者が正しく送ったU+FFFDと区別できず、全fieldに規則を足すことになる）。(C) `400 VALIDATION_FAILED` とする案（fieldの値の誤りではなく、bodyの符号化の誤りであり、`SEC-API-022` の「invalid JSON / syntax」に当たる。RFC 8259 §8.1 はJSON textをUTF-8と定める）。(D) `415 UNSUPPORTED_MEDIA_TYPE` とする案（Content-Typeは正しく、中身の誤りなので当たらない）。
- 理由: 置き換えを許すと、`SPEC-030` §9.2・`BR-SAL-010`・§46.1 などが禁じる「U+FFFDへの置き換えによる補正」が、JSONの解析より前の段階で起き、置き換えた値がbodyの検証を通れば、成功応答とともに送った値と異なる値が保存される。`SEC-API-015` はmalformed JSONをBusiness inputとして処理しないことを求めている。既存の `MALFORMED_REQUEST` の範囲を明確にするだけであり、SemVerはMINOR（受け付ける入力を狭める明確化。`UCR-030-001`、`UCR-180-004` の前例と同じ）とした。
- 変更しない場合の影響: canonical JSON Operationで、不正なbyte列をU+FFFDへ置き換えた値が当該Operationのbodyの検証を通る場合（ProfileやSponsor Logoの表示名、Eventの名称、Announcementの題名など、文字列のfieldの値の中に不正なbyte列がある場合）、要求が `2xx` で受け付けられ、送った値と異なる値が保存されうる。置き換えた値が検証を通らない場合（Orderの取消・Checkoutのように厳密な `{}` を求めるOperationや、fieldの名前の中に不正なbyte列がある場合など）は、同じ符号化の誤りが `400 MALFORMED_REQUEST` ではなく `400 VALIDATION_FAILED` になる。実装ごとに拒否・置換の扱いが分かれる。
- 影響を受ける可能性がある仕様書: SPEC-140（`SEC-API-015`・`022`。変更不要）、SPEC-170（Test Case IDは実装のWork Planが割り当てる。本文の変更は不要）、SPEC-200（変更不要）。

### UCR-110-034 — INCORPORATED

- **Status:** `INCORPORATED`。本改訂（v2.44.0）で §33 `API-TKT-001`・`API-TKT-002` と §61 Acceptance 77へ反映した（プロジェクト所有者の決定、2026-12-30。`SPEC-000` §8）。Pull Request #219 のレビューを受けて、不整合のTicketの受付可否の表示（要求7）を加え、`SPEC-050` §18.6 に反映した（`SPEC-050` v2.7.0。プロジェクト所有者の決定、2026-12-31）。新しいerror code・State・Capability・Operation・DB列は追加していない（`400 VALIDATION_FAILED`・`404 RESOURCE_NOT_FOUND`・`503 DATABASE_TEMPORARY_FAILURE` は §21 の既存のcode、`tickets.self.read` は `SPEC-060` の既存のCapabilityである）。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-110 §33（`API-TKT-001`、`API-TKT-002`）、§61。§9、§12（`API-QRY-005`）、§22、§24、§39、§50、§51、§56.1、`API-TKT-003` の本文は変更しない。
- 現在の仕様（改訂前）: `API-TKT-001` は「Capability `tickets.self.read`; owner profile relation。Order `CONFIRMED` で正規発行済みTicketだけ」とだけ定め、itemの形、query parameter、cursorと本人の結び付きを定めていなかった。`API-TKT-002` は「Owner-safe query。Response: `ticket_ref`, state, offering summary, issuance ordinalの公開不要な内部意味は漏らさない、check-in summary if used」とだけ定め、key名、offering summaryの中身、Orderへの参照、時刻、check-in summaryの中身、Orderが `CONFIRMED` でないTicketの扱い、`state` を時刻から導くかを定めていなかった。`SPEC-050` §18.5・§18.6 は、Ticket種別名、Ticket State、対応OrderへのLink、受付に使用できるかどうかの表示を求めていた。
- 要求する変更（決定）:
  1. `API-TKT-001` の `data` は §12 の `{ items, page }` とし、itemを `{ticket_ref, state, offering: {offering_ref, name}, order_ref, issued_at}` とする。`state` は保存されたEntry Ticket Stateをそのまま返し、時刻から別のStateを導かない。`offering.name` は当該Order Itemの `item_name_snapshot` とする。
  2. `API-TKT-002` の `data` は1のitemに `check_in`（Check-inの行があれば `{checked_in_at}`、なければ `null`。Ticket Stateによらない）を加えたものとする。
  3. 両Operationは、issuance ordinalとそれから導ける番号、Internal ID、Owner・Staff・Role Assignmentの識別子、`valid_from`・`valid_until`、QR payload・token、Stripe ID、Eventの情報を返さない。
  4. 対象は、検証済みPrincipalのBusiness ProfileがOwnerで、Orderが `CONFIRMED` のEntry Ticketとし、Owner条件とOrder Stateの条件を同じqueryの条件に含める。一覧はTicket Stateを問わず全件を返す。詳細は、存在しないTicket、別OwnerのTicket、Orderが `CONFIRMED` でないTicketを同じ `404 RESOURCE_NOT_FOUND` とする。
  5. `API-TKT-001` のqueryは `limit` と `cursor` だけとし、他は `400 VALIDATION_FAILED` とする。cursorは本人のBusiness Profileに結び付け、別のProfileへ発行されたcursorは署名の不一致として `400 VALIDATION_FAILED`（`details: null`）とする（`API-ORD-001` と同じ）。
  6. `API-TKT-002` はquery parameterを読まず、未知のquery parameterがあっても応答を変えない。
  7. 詳細でTicket StateとCheck-inが食い違っていても（`SPEC-080` §43）、保存値をそのまま返し、`500` にせず、Caseを作らない。Clientは `state` が `VALID` で `check_in` が `null` の場合だけ受付に使用可能と表示し、`VALID` で `check_in` があるTicketを使用可能と表示しない（`SPEC-050` §18.6 に反映）。検出とConsistency Reviewへの追跡（`TQR-REC-005`）は、Check-inの経路（`TQR-OUT-005`、`TQR-REC-006`）と `SPEC-150` §42 の照合（`REL-TQR-010`）が行う。
- 理由: PR-L1-5bが `API-TKT-001`・`002` をmountする。形と条件が決まらないと、Client（`SPEC-050` PG-MYP-005〜006）とtestがSPECから期待値を導けない（`SPEC-190` `DEV-AI-002`）。`name` を購入時のSnapshotとすることで、販売設定の変更後も注文詳細とTicketの表示が一致する（`UCR-110-019` と同じ）。Order State Machine（`SPEC-030` §11.5・§11.8）では `CONFIRMED` から出る遷移がなく、返金・取消はTicket側のStateで表すので、全StateのTicketを返せば画面は現在のStateを示せる。Entryの入場権有効期間を定める規則はなく（`SPEC-080` §33 は期間が設定される場合の扱いだけを定める。Offeringの `checkin_opens_at`・`checkin_closes_at` は受付期間であり、これを入場権有効期間とする規則はなく、`SPEC-100` §24 の `valid_from`・`valid_until` に値を設定する規則もない）、読取りでStateを導くと規則を発明することになるので、保存値を返す。本人向けの読取りは書込みを伴わないので、不整合のCaseは既存の照合に任せる。cursorを本人に結び付けることで、他人へ発行されたcursorを自分の一覧に使えない（新しいerror codeは足さず、§12 の署名の不一致に含める）。
- 検討した別案: (1) `offering.name` をOfferingの現在の `name` とする案（「offering summary」の字義に近いが、名前の変更後に注文詳細と食い違う）。(2) itemを平らな `offering_name` とする案（`API-GDS-SELF-002` の `goods: {goods_ref, name}` と揃わない）。(3) ordinalから「n枚目」を返す案（画面が求めず、公開してよい意味の境界を新たに定める必要がある）。(4) Eventの名前・日時を加える案（画面の項目にない。必要になれば §5 のとおりadditiveに足せる）。(5) Offeringの `checkin_closes_at` 以後の `VALID` を `EXPIRED` と返す案（Check-in windowと入場権の有効期間〔`SPEC-080` §33〕を同一視する）。(6) `usable: boolean` を加える案（5と同じ時刻の判断をserverに持ち込む）。(7) Orderが `CONFIRMED` でないTicketの詳細を `500` とする案（本人に原因不明の失敗を見せ、`404` との違いで存在を推測させうる）。(8) check-in summaryを `USED` のときだけ返す案（StateとCheck-inの不整合を表示で隠す。不整合の検出とCaseは `SPEC-150` §42 の照合が担う）。(9) 詳細で不整合を検出したらCaseを作る案（本人の読取りに書込みを持ち込み、同じ不整合を照合と二重に起票しうる）。いずれも採らなかった。
- 変更しない場合の影響: 一覧・詳細のkey、種別名の出どころ、ordinalの扱い、Check-inの中身、未確定のOrderのTicketの応答を実装が推測で決める。Webは接続先の形を決められず、`SPEC-050` の表示項目を満たせるかが実装に依存する。`API-TKT-003` とStateの扱いが食い違いうる。
- 影響を受ける可能性がある仕様書: SPEC-050（§18.6 の「受付に使用できるかどうか」とState / Actionの表を、`state` と `check_in` で判定する形にした。v2.7.0。§18.5 は本改訂の形で満たし、変更不要）、SPEC-080（`TQR-DSP-001`〜`004` と §15 の手順。変更不要。§15 の手順6は `PG-MYP-006` にも及ぶが、Entryの入場権有効期間を定める規則がないため現時点で評価するものはない。§43 の不整合の扱いは変えない）、SPEC-150（§42 の照合、`REL-TQR-010`。変更不要）、SPEC-100（変更不要。runtimeの列単位のSELECTは実装のmigrationで足す）、SPEC-060（`tickets.self.read` は既存。変更不要）、SPEC-140（変更不要）、SPEC-170（本文の変更は不要で、Test Case IDは実装のWork Planが割り当てる）、SPEC-200（変更不要）。
- 範囲外として残す事項: Entryの入場権有効期間の規則（定めるときに `API-TKT-001`〜`003` の時刻由来の評価を合わせて見直す）。`API-TKT-003` のQR表示の可否の判定（`VALID` でCheck-inがあるTicketにQRを返すかを含む。`SPEC-080` §16・`TQR-REC-005`。PR-L1-5cの範囲）。Karaoke・Goodsの本人向け一覧・詳細（`API-KRK-SELF-*`、`API-GDS-SELF-*`）。Webのmockの型（`offeringName` など）を本文の形へ合わせること（実装の作業）。

### UCR-110-035 — INCORPORATED

- **Status:** `INCORPORATED`（v2.46.0 で §33・§52・§61 へ反映。プロジェクト所有者の決定、2026-12-31、`SPEC-000` §8。本改訂 v2.47.0 で、2の記録の途中で別の復元できないTokenに替わった場合の応答を §33 に加えた。Pull Request #223 のレビュー、プロジェクト所有者の決定、2027-01-01）。新しいerror code・State・Capability・Operation・DB列・reason codeは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: `SPEC-110` §33（`API-TKT-003`）、§52、§61、`SPEC-080` §16・§42・§43、`SPEC-150` §29〜§31・§43・§44（`REL-REC-023`）・§66、`SPEC-100` §43・§48、`SPEC-050` §18.7、`SPEC-140` §35（`SEC-API-021`）、`SPEC-170` §35。
- 現在の仕様（改訂前）: `API-TKT-003` は `VALID` を前提とし、終端のStateを `409 STATE_CONFLICT` とするだけで、`VALID` でCheck-inがあるTicket（`UCR-110-034` が範囲外として残した事項）、保存したTokenを復元できない場合、404の対象、`details`、判定の順、`COMMIT` の結果が不明な場合を定めていなかった。`SPEC-080` §16 は `VALID` を「可」とし、同 §43 と `SPEC-050` §18.6 は `VALID` でCheck-inがある状態を不整合とし、読み方が一つに決まらなかった。`SPEC-150` `REL-TQR-007` はConsistency Reviewへ送ることを求めるが、`dedupe_key`・対象FK・`details` を定める規則がなかった。`SPEC-140` `SEC-API-021` は `GET` でのDomain mutationを例外なく禁じ、`SPEC-080` §15 の手順8と本書 §33 が定める表示時の初回発行と食い違っていた。
- 要求する変更（決定）:
  1. `VALID` でCheck-inがあるTicketには、QRを返さず発行もせず `409 CONSISTENCY_REVIEW_REQUIRED` を返す。本OperationはCaseを作らない。
  2. 読取りを許可したkey versionのTokenを復元できない場合は、`TQR_TOKEN_CORRELATION_INCONSISTENT` のCaseを `REL-REC-023` のkeyで作り、`409 CONSISTENCY_REVIEW_REQUIRED` を返す。Caseの記録の途中でrotationされたTokenについてCaseを残さないよう、INSERTの後にも読み直す（Pull Request #222 のレビュー）。
  3. 許可していないkey versionのTokenは、Caseを作らず `503 TEMPORARY_UNAVAILABLE` を返す。
  4. 2・3とも新しいTokenを発行せず、`security.fail_closed.triggered`（`qr_key`）を出す。
  5. 404の対象、query parameter、`details`、時刻由来のexpiration、Capability、cache headerを `API-TKT-001`・`002` とそろえ、判定の順と `COMMIT` の結果が不明な場合を定める。
  6. `SPEC-140` `SEC-API-021` に、本Operationの初回発行と2のCaseの記録だけを例外として加える。
- 決定の範囲: プロジェクト所有者が選択肢から決めたのは1・3・6であり、2は `REL-TQR-007` が求めるReviewの、4は既存の規則（`REL-TQR-007`・`OBS-TQR-005`）の、5は `UCR-110-034` と既存の規則（`REL-DB-006`〜`008`）の当てはめである。5のうち、`COMMIT` の結果が不明な場合の読み直しと競合に負けて読んだTokenにも1〜4の判定を当てはめることは、Pull Request #222 のレビューを受けて明記した。
- 理由: (1) Check-inがあるTicketのQRは受付で成立せず（`TQR-REC-006`）、`SPEC-050` §18.6 はそのTicketのQR Actionを無効にする。同じ性質のKaraokeの不整合は「有効QRを返さず」とする（`TQR-DSP-007`）。(2) Caseを作る経路を照合とCheck-inに限ると、二重の起票が起きず、そのreasonの `dedupe_key` を1か所で定められる。(3) 許可していないversionは、鍵の設定を直すかkey migrationを終えれば、行を変えずに直る。Ticketごとの不整合として起票すると、設定の誤り1つで表示したTicketの数だけCaseができる。
- 検討した別案:
  - `VALID` でCheck-inがあってもQRを返す案: 受付で必ず拒否されるQRを「利用可能」として渡すため不採用。
  - 同じ場合に `409 STATE_CONFLICT` を返す案: 通常の終端と区別できず、調査の対象であることが伝わらないため不採用。
  - 同じ場合に本OperationでもCaseを作る案: 照合と同じkeyの規則をここで先に定める必要があり、本件の範囲を超えるため不採用。照合の実装（PR-L1-5d以降）で `REL-TQR-010` のkeyを定めるときに見直せる。
  - 許可していないversionを `SECURITY_KEY_VERSION_INCONSISTENT` のCaseと409にする案: 上の理由(3)で不採用。
  - 復元できないTokenを失効させて新しいTokenを発行する案: `REL-TQR-007` に反するため不採用。
  - 発行を `POST` の別Operationに分ける案: `SPEC-080` §15 の手順8が表示の中での冪等な発行を定めており、表示に2回の要求が要るようになるため不採用。
- 変更しない場合の影響: 実装が不整合の扱いを推測し、受付で拒否されるQRを渡すか、復元できない行に対して新しいTokenを作って原因を隠すおそれがある。
- 影響を受ける可能性がある仕様書: `SPEC-050`、`SPEC-080`、`SPEC-100`、`SPEC-140`、`SPEC-150`、`SPEC-170`（本改訂で反映）。`SPEC-160` は変更なし。
- 範囲外として残す事項: Karaoke QR（`API-KRK-SELF-003`）の同じ場合の扱いと、`GET` での初回発行を `SPEC-140` `SEC-API-021` の例外とするかどうか（実装の前に定める）。`TQR_CHECKIN_STATE_INCONSISTENT`・`TQR_KEY_MIGRATION_FAILED`・`SECURITY_KEY_VERSION_INCONSISTENT` の `dedupe_key`（照合を実装するときに定める）。Check-inの経路（`API-STF-*`）で復元・照合に失敗した場合の起票の実装。

### UCR-080-001 — INCORPORATED（SPEC-080起票）

- **Status:** `INCORPORATED`（本改訂 v2.49.0。プロジェクト所有者の決定、2027-01-01）。§21 の `OUTSIDE_CHECKIN_WINDOW` の意味にEntryを加え、§37 にlockの後の再検証、復元しないこと、Roleの再確認、不整合のCase、成功のAuditを、§38 にKaraokeで置き換える手順とKaraokeへ及ばない範囲を、§39 と §51 に `COMMIT` の結果が不明な場合の照合を加え、§61 Acceptance 81 を足した。Operation、Capability、error code、outcomeとHTTPの対応は変えない。要求・理由・検討した別案は `SPEC-080` §69 `UCR-080-001` に記録した。

### UCR-070-004 — INCORPORATED（SPEC-070起票）

- **Status:** `INCORPORATED`（本改訂 v2.35.0）。§32 手順13・15、§32.1、`API-ADM-REC-004` のPreconditionに、確定の前にStripeからPaymentIntentと `latest_charge` のChargeを取り直し、Business Confirmation transactionがOrder `CONFIRMED` と同じtransactionでPayment Bindingに記録することを加えた。§32.1 に、確定の前提（`SPEC-150` `REL-PAY-017`、`UCR-150-011`）の確認を参照として加えた。HTTP応答・error code・Operationは変えない。要求・理由・検討した別案は `SPEC-070` §55 `UCR-070-004` と `SPEC-150` §67 `UCR-150-011` に記録した。

### UCR-150-011 — INCORPORATED（SPEC-150起票）

- **Status:** `INCORPORATED`（本改訂 v2.35.0）。§32 手順15と §32.1 に、確定のtransactionの前提の確認と、成り立たない場合のOrder・Case・Receipt（`REVIEW_REQUIRED`）の記録を参照として加えた。`API-ADM-REC-004` と §61 Acceptance 71 に、前提が成り立たない場合はCaseをcommitしてから既存の `409 CONSISTENCY_REVIEW_REQUIRED` を返し、Transport Idempotencyの記録を書かないことを加えた（`SPEC-150` `REL-REC-018` の `API-ORD-002` と同じ扱い）。Pull Request #173 のレビューを受けて、Orderの変更は業務更新であり §18.1 `API-IDM-004` と食い違うため、記録は成功の場合と同じ位置でINSERTし、同じcommitで確定する形に改めた。同じレビューを受けて、§32 手順14に、`SPEC-070` §19 の11・12を手順14では確かめず手順15のtransactionが確かめることを加えた（`SPEC-070` `PAY-WHK-017`）。新しいOperation・error code・Stateは加えない。要求・理由・検討した別案は `SPEC-150` §67 `UCR-150-011` に記録した。

### UCR-150-012 — INCORPORATED（SPEC-150起票）

- **Status:** `INCORPORATED`（本改訂 v2.45.0）。§32 手順11・12・14・15に、Payment Bindingへ解決できないSession（`SPEC-150` `REL-WHK-010`）、transactionの前の不一致とBindingの非active・Sessionの未完了（`REL-PAY-018`）、確定のtransactionが `PREPARED`・終端で戻った場合のReview記録のtransaction（`REL-PAY-018`）、`checkout.session.expired` の扱い（`REL-PAY-019`）を参照として加え、§61 Acceptance 78 を足した。§32.2 の表、§48.3.8 のallowlist、error code、Operationは変えない。要求・理由・検討した別案は `SPEC-150` §67 `UCR-150-012` に記録した。
