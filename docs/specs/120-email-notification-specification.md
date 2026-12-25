---
spec_id: SPEC-120
title: Email Notification Specification
version: 3.0.0
status: provisional
depends_on:
  - SPEC-000
  - SPEC-010
  - SPEC-020
  - SPEC-030
  - SPEC-050
  - SPEC-060
  - SPEC-070
  - SPEC-090
  - SPEC-100
  - SPEC-110
related_specs:
  - SPEC-040
  - SPEC-080
  - SPEC-130
  - SPEC-140
  - SPEC-150
  - SPEC-160
  - SPEC-170
  - SPEC-180
  - SPEC-200
---

# 120 Email Notification Specification

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるBusiness Email / Notificationの通知種別、Notification Request lifecycle、送信Trigger、Recipient resolution、React Email Template contract、ZeptoMail連携、送信worker、delivery attempt、冪等性、retry、provider failure、Business Transactionとの分離、Notification cancellation、Email内link、personal data、Administrator recovery operation、および失敗・recovery境界を定義する。

本書は **Email / Notification contractのCanonical Owner** である。

本書は、`SPEC-030` が定義する `Notification Request` Domainと、`SPEC-100` が定義する `app.notification_requests` を変更しない。Email配送の都合でOrder、Ticket、Karaoke Reservation、Goods購入、Refundその他のBusiness Transactionの確定条件を追加または再定義してはならない。

特に次を不変とする。

- Email配送成功はBusiness ConfirmationのPreconditionではない。
- Email配送失敗を理由に確定済みOrder / Ticket / Reservation / Goods購入をRollbackしない。
- Notification retryは元Business Transactionを再実行しない。
- Email未達でもCustomerはMypageからBusiness Database上の確定済み権利を確認できる。
- Business DatabaseがNotification RequestのSystem of Recordであり、ZeptoMailの状態だけからDomain stateを逆算しない。

本書はMVP、Step1、Step2等の実装段階で仕様を分断しない。長期運用される完成システムを対象とする。

---

## 2. 適用範囲

本書は以下へ適用する。

- Business TransactionからのNotification Request生成
- Entry Ticket購入完了通知
- Karaoke Reservation完了通知
- Goods購入完了通知
- Karaoke Reservation取消通知
- Full Refund完了通知
- Notification Requestのclaim / send / retry / cancel
- Business ProfileからNeon Auth Identityを経由したrecipient Email解決
- recipient Email snapshot
- React EmailによるHTML / plain-text rendering
- ZeptoMail Send Mail API
- ZeptoMail Webhook
- provider message ID / delivery event correlation
- provider response loss / unknown result
- concurrent worker control
- Administratorによる通知確認・失敗通知retry・未送信通知cancel
- Email delivery support persistence

以下は本書のCanonical Ownerではない。

- Account verification / Password reset等のCredential lifecycle: Neon Auth / `SPEC-060`
- Order / Stripe / Refundのfinancial lifecycle: `SPEC-070`
- Ticket / QR / Check-in lifecycle: `SPEC-080`
- Karaoke Reservation state / cancellation semantics: `SPEC-090`
- 既存Business tableのphysical schema: `SPEC-100`
- 一般Business API contract: `SPEC-110`
- Admin / Staff画面・操作導線: `SPEC-130`
- Security Control全般・PII retention最終policy: `SPEC-140`
- 共通retry回数・backoff・Runbook: `SPEC-150`
- log / metric / audit event schema: `SPEC-160`
- Test case詳細: `SPEC-170`
- Hosting / Secret配置 / scheduler設定: `SPEC-180`

---

## 3. 依存仕様と優先解釈

本書は以下へ直接依存する。

- `SPEC-000`: Canonical Owner、`depends_on`、Upstream Change Request、未決定事項の決定規則
- `SPEC-010`: System Boundary、Email Provider（ZeptoMail）責務、`INV-010-01〜10`
- `SPEC-020`: `FR-EML-001〜012`、関連 `FR-AUTH-*`, `FR-MYP-*`, `FR-ADM-*`, `FR-XFN-*`
- `SPEC-030`: Notification Request State、`BR-NTF-001〜006`、`DI-030-008`, `DI-030-012`
- `SPEC-050`: Email CTAが接続する既存Page / Route
- `SPEC-060`: Auth Identity / Business Profile relation、Email verified access boundary、既存Capability
- `SPEC-070`: Business Confirmation、full Refund、Payment failure / recovery境界
- `SPEC-090`: Karaoke Reservation Confirmation / Cancellationの正規条件
- `SPEC-100`: `app.notification_requests`、DB naming / transaction / lock / migration rule
- `SPEC-110`: `/api/v1`、namespace、Hono RPC、Zod、common error、Administrator server operation boundary

`SPEC-040` と `SPEC-080` はFlowおよびTicket表示のTraceabilityに使用する関連仕様であり、本書はそれらのCanonical state / QR contractを再定義しない。

上流仕様との矛盾は確認されなかった。本書は新しいDomain StateまたはOperational Capabilityを追加しない。

---

## 4. Canonical Terms

| Term | 本書での意味 |
|---|---|
| Business Notification | Order / Reservation / Refund等の確定Business Eventから派生するTransactional Email |
| Auth Notification | Neon Authが所有するAccount verification / Password reset等のCredential lifecycle Email |
| Notification Request | `SPEC-030` の再試行可能なDomain要求。`app.notification_requests` がSystem of Record |
| Notification Type | 同一論理通知の意味・Template contract・Triggerを識別する固定string |
| Business Cause | 同一Business Eventから同一論理Notificationを最大1件にする原因 |
| Business Cause Key | `app.notification_requests.business_cause_key` に保存するUUID |
| Email Delivery Job | 1 Notification Requestに1件対応するEmail配送processing support row。Domain Entityではない |
| Delivery Attempt | Recipient resolution / render / provider requestを追跡する1回の配送処理履歴 |
| Provider Acceptance | ZeptoMail Send Mail APIがrequestを受理し `request_id` を返した、または同等事実を署名検証済みWebhookで再照合できた状態 |
| Provider Delivery Event | Delivered、Soft bounce、Hard bounce、Feedback loop等（§27）、Provider Acceptance後の配送網結果 |
| Recipient Snapshot | 初回provider送信前にNeon Authからserver-side解決したverified Email addressのsnapshot |
| Provider Correlation Key | Delivery Attemptごとに1つ作り、ZeptoMailの `client_reference` としてProviderへ渡す相関key（§25）。Provider側の重複送信抑止（idempotency）を意味しない |
| Provider Result Lookup | ZeptoMailの送信記録（Email Logs API）を照会すること。本書の照合には使わない（§28.3、G-d10。利用者の決定、2026-12-21） |
| Transport Idempotency Key | Administrator HTTP mutation retryを相関する `Idempotency-Key` |
| Unknown Provider Result | Provider requestを開始した可能性があるが、accept / rejectを安全に確定できない状態 |
| Claim Lease | Workerが同一Delivery Jobを同時処理しないための期限付きprocessing ownership |
| Processing State | Email delivery support tableだけに存在する物理処理状態。Notification Domain Stateではない |

---

# Part I — Authentication Notificationとの境界

## 5. Neon Auth Notification

次はNeon Authが所有するAuthentication / Credential lifecycleであり、本書のBusiness Notificationへ統合しない。

- Account verification
- Password reset
- Neon Authが正規に提供するCredential / Session lifecycleに付随する通知

**EML-AUTH-001:** Account verification / Password reset tokenを `app.notification_requests`、`render_context`、React Email Business Templateへ複製してはならない。

**EML-AUTH-002:** Business DatabaseへPassword、password hash、refresh credential、password reset token、email verification tokenを保存してはならない。

**EML-AUTH-003:** `FR-EML-001` はNeon Auth notificationを利用可能にする要件であり、Business Notification workerがCredential lifecycleのSystem of Recordになることを意味しない。

採用するAccount確認、Email OTP、Magic Link、Password resetのメールはNeon標準テンプレートでNeonが生成・送信管理し、環境専用のZeptoMail SMTP（Business Notification用とは別のAgent。§24 `EML-RSD-003`）で配送する。SMTP credential / senderはNeonの保護設定に置き、Business Notification用token・Job・template・retry lifecycleとは分離する。Auth Email Webhook / 独自Authメールworkerは追加しない。

2026-12-09〜10に `development` で、確認メール・Email OTP・Magic LinkがZeptoMail SMTPを通って届き、完了まで通ることを確認した。ZeptoMailのlogでは、これらはNeon Auth用のAgentにだけ記録され、Business Notification用のAgentには現れなかった（`OPEN-MAIL-9`）。Neon標準テンプレートは英語で、件名にNeonのproject名が入る。Neonの資料では、画面からのテンプレートの編集は提供されていない。

---

## 6. Business Notification

Business NotificationはHono APIがBusiness Databaseの確定状態を根拠に生成し、ZeptoMailへ配送を依頼する。

Business NotificationのrecipientはClient入力Email、Stripe Checkout customer email、URL query、Browser stateから決定しない。

**EML-AUTH-004:** Business Notification recipient authorityは、`recipient_profile_id` → `Business Profile.auth_subject` → Neon Auth server-side lookupである。

**EML-AUTH-005:** Stripe側のCustomer emailまたはCheckout emailをBusiness Notification recipient authorityへ使用してはならない。

---

# Part II — Notification Request Domain Contract

## 7. Notification Request State

`SPEC-030` のStateをそのまま使用し、新しいDomain Stateを追加しない。

```text
PENDING
SENT
FAILED_RETRYABLE
CANCELED
```

許可遷移も変更しない。

```text
PENDING -> SENT
PENDING -> FAILED_RETRYABLE
FAILED_RETRYABLE -> SENT
FAILED_RETRYABLE -> FAILED_RETRYABLE
PENDING -> CANCELED
FAILED_RETRYABLE -> CANCELED
```

### 7.1 Stateの本書上の意味

| State | Email上の意味 |
|---|---|
| `PENDING` | Notification Requestは永続化済みで、ZeptoMail Provider Acceptanceは未確認 |
| `SENT` | ZeptoMail Provider Acceptanceが安全に確認され、Provider Correlation KeyによるAttemptとの相関を永続化できた |
| `FAILED_RETRYABLE` | Notificationだけの再処理対象。自動retry可能とは限らず、support state `BLOCKED` の場合は条件修復またはAdministrator recoveryを要する |
| `CANCELED` | Provider Acceptance前に送信不要化した要求。元Business Transactionへ作用しない |

**EML-NTF-001:** `SENT` は「recipient mailboxへ必ず到達した」ことを意味しない。ZeptoMailによるProvider Acceptanceを意味する。

**EML-NTF-002:** Soft bounce / Hard bounce / Feedback loop等のProvider Delivery Event（§27）がProvider Acceptance後に到着しても、`SENT` から `FAILED_RETRYABLE` / `CANCELED` へ遷移させない。

理由は、`SPEC-030` に `SENT` からの遷移が存在せず、Provider内部の配送結果をBusiness Domain Authorityへ昇格させないためである。

### 7.2 Owner Order notification summary

**EML-NTF-003:** `API-ORD-003.notification_summary` は当該Orderの購入／予約確認通知だけを所有者へ粗く射影する。対応はEntry→`ENTRY_PURCHASE_CONFIRMED`、Goods→`GOODS_PURCHASE_CONFIRMED`、複合→`ENTRY_GOODS_PURCHASE_CONFIRMED`、Karaoke→`KARAOKE_RESERVATION_CONFIRMED`。取消／返金通知、宛先、本文、Provider ID／内部エラーは含めない。これは表示用DTOでありNotification／Orderの新Domain Stateではない。

| summary.status | 射影条件 |
|---|---|
| `ATTENTION_REQUIRED` | 対象確認通知に `FAILED_RETRYABLE` がある。またはCONFIRMEDの確認通知が欠落している（Karaokeの正規取消によるsuppressionは除く） |
| `PENDING` | 上記に該当せず、対象にPENDINGがある |
| `SENT` | 上記に該当せず、対象にSENTがある。Provider受付済みであって受信箱への配送保証ではない |
| `NONE` | 対象となる有効な確認通知がない（購入未確定、または正規suppressionで全件CANCELED等） |

上から優先して評価し、CANCELEDは集約対象から除く。確認通知欠落は§8.4の同一Business Causeによる補完／既存Reviewへ接続し、Order確定や権利を再実行しない。通知サマリーだけが取得不能の場合はfieldをnullとしてOrder参照の成功を維持するが、NONE／SENTへ推測しない。Owner認可・Order本体取得の失敗はこの扱いで隠蔽しない。retry／cancel権限を所有者へ追加しない。

---

## 8. Notification Request generation boundary

### 8.1 正常生成

Order / Reservation等の正規Business Transactionでは、上流仕様のmandatory Domain effectが成立した後、同じBusiness Database transactionの最後のoutbox-like adjunctとして以下を行ってよい。

1. Notification Typeを決定する。
2. source EntityとRecipient Business Profileをserver-sideで決定する。
3. deterministic `business_cause_key` を生成する。
4. non-secret `render_context` snapshotを構築する。
5. `app.notification_requests` をinsertする。
6. 同じtransactionで対応 `app.email_delivery_jobs` をinsertする。
7. transaction commit後にのみworkerから可視化される。

ZeptoMail call、Neon Auth recipient lookup、React Email renderはこのBusiness transaction内で実行しない。

**EML-GEN-001:** Notification Request rowを同じcommit boundaryへ含めることは許可するが、Email Provider配送成功をBusiness commit条件へ含めてはならない。

**EML-GEN-002:** Notification Request生成のためにStripe / ZeptoMail / Neon Auth network callをBusiness Database transaction内で保持してはならない。

### 8.2 Business Cause Key

`business_cause_key` はapplication固定UUID namespaceを用いるUUIDv5として生成する。

Canonical name input:

```text
<notification_type>:<source_public_ref>:<event_discriminator>
```

`event_discriminator` は本書のNotification Typeごとに固定する。

例:

```text
ENTRY_PURCHASE_CONFIRMED:<order_ref>:CONFIRMED
KARAOKE_RESERVATION_CONFIRMED:<reservation_ref>:CONFIRMED
GOODS_PURCHASE_CONFIRMED:<order_ref>:CONFIRMED
ENTRY_GOODS_PURCHASE_CONFIRMED:<order_ref>:CONFIRMED
KARAOKE_RESERVATION_CANCELED:<reservation_ref>:CANCELED
ORDER_REFUND_SUCCEEDED:<order_ref>:FULL_REFUND_SUCCEEDED
```

UUID namespace自体はapplication source codeのconstantとして固定し、environmentごとにランダム変更しない。

**EML-GEN-003:** Transport `Idempotency-Key`、Request ID、worker IDを`business_cause_key`へ使用してはならない。

### 8.3 Duplicate generation

生成時は `business_cause_key UNIQUE` を最終防御とする。

既存rowが見つかった場合は次を再照合する。

- `notification_type`
- `recipient_profile_id`
- source Order / Reservation relation
- render context schema version / deterministic context hash

一致する場合は既存Notification Requestへ収束する。

一致しない場合は「同じBusiness Causeへ異なる通知内容を割り当てた」Consistency Failureであり、既存rowを上書きせず、source Order / Reservationを対象とするConsistency Review Caseを作成する。

**EML-GEN-004:** Unique violationをblind retryで2件目へ変換しない。

### 8.4 生成漏れrecovery

既にBusiness Transactionがcommit済みなのに期待されるNotification Requestが存在しないことが検出された場合、source Business stateからNotification Type / Business Cause / render contextを再導出し、同じ `business_cause_key` でNotification Requestだけを補完してよい。

この補完処理は次を行わない。

- Order再確定
- Ticket再発行
- Reservation再確定
- Inventory再更新
- Refund再実行

**EML-GEN-005:** Notification Requestの後追い補完はNotification recoveryであり、元Business Transaction retryではない。

### 8.5 DB failure

Notification Request insertを含むDB transaction自体がcommitできない場合、そのtransactionを成功と偽装しない。これはEmail Provider failureではなくBusiness Database failureであり、上流Business TransactionのDB failure semanticsに従う。

既に元Business Transactionが別の正常commitで成立済みで、Notification Requestだけが欠落したことが後で判明した場合は8.4を使用する。

---

# Part III — Canonical Notification Types

## 9. Notification Type一覧

本仕様でCanonicalに定義するBusiness Notification Typeは次の6種類とする。

| Notification Type | Trigger | Source | Recipient | Template |
|---|---|---|---|---|
| `ENTRY_PURCHASE_CONFIRMED` | Entry Purchase Business Confirmation | Order | Order Customer | `entry-purchase-confirmation` v1 |
| `KARAOKE_RESERVATION_CONFIRMED` | Karaoke Reservation Business Confirmation | Order + Reservation | Reservation Owner | `karaoke-reservation-confirmation` v1 |
| `GOODS_PURCHASE_CONFIRMED` | Goods Purchase Business Confirmation | Order | Order Customer | `goods-purchase-confirmation` v1 |
| `ENTRY_GOODS_PURCHASE_CONFIRMED` | Combined Purchase Business Confirmation | Order | Order Customer | `entry-goods-purchase-confirmation` v1 |
| `KARAOKE_RESERVATION_CANCELED` | 正規Reservation `CONFIRMED -> CANCELED` commit | Reservation + related Order | Reservation Owner | `karaoke-reservation-cancellation` v1 |
| `ORDER_REFUND_SUCCEEDED` | 正規full Refund Record `SUCCEEDED` | Order | Order Customer | `order-refund-succeeded` v1 |

以下はNotification Typeではない。

- Administratorによるretry / resend: 既存Notification Requestの再処理
- ZeptoMail bounce / complaint: Provider Delivery Event
- Neon Auth verification / password reset: Auth Notification

Goods Handoff完了後Emailは本バージョンでは追加しない。会場で既に対面受け渡しが完了した事実をEmail送信必須要件へ昇格させる上流Requirementがなく、`FR-EML-005` を理由に不要な通知種別を増やさないためである。

---

## 10. `ENTRY_PURCHASE_CONFIRMED`

- **Trigger:** `ENTRY_TICKET_PURCHASE` OrderのBusiness Confirmationが `SPEC-070` に従って成立
- **Business Cause:** `ENTRY_PURCHASE_CONFIRMED:<order_ref>:CONFIRMED`
- **Recipient:** Order Customer Business Profile
- **Source:** `source_order_id = Order`; `source_reservation_id = NULL`
- **Generation:** Business Confirmation transactionのmandatory Ticket issuance成立後
- **Suppression:** Provider Acceptance前でもOrder `CONFIRMED` というhistorical event自体は取消さない。通常は送信対象を維持する
- **Subject:** `【{event_name}】入場チケット購入完了のお知らせ`
- **Template:** `entry-purchase-confirmation` v1
- **CTA:** `/mypage/orders/{order_ref}` (`PG-MYP-004`)
- **Retry:** 同一Notification Request / 同一Business Causeのみ
- **Duplicate prevention:** `business_cause_key UNIQUE`
- **Trace:** `FR-EML-002,006〜011`, `FR-TKT-012〜022`, `BR-NTF-001〜006`, `PAY-CFM-*`, `PG-MYP-004〜007`

Required render context:

```ts
{
  event_name: string;
  order_ref: uuid;
  confirmed_at: isoUtc;
  total: Money;
  entry_items: Array<{
    offering_name: string;
    quantity: positiveInteger;
  }>;
}
```

---

## 11. `KARAOKE_RESERVATION_CONFIRMED`

- **Trigger:** `KARAOKE_PURCHASE` Business ConfirmationでReservation `CONFIRMED` とKaraoke Ticket発行が成立
- **Business Cause:** `KARAOKE_RESERVATION_CONFIRMED:<reservation_ref>:CONFIRMED`
- **Recipient:** Reservation Owner Business Profile
- **Source:** `source_order_id` と `source_reservation_id` の両方を設定
- **Generation:** Reservation / Ticket成立とOrder confirmationのcommit boundary
- **Suppression:** Provider call開始前にReservationが既に `CANCELED` と確認できた場合、未送信confirmationを `CANCELED` とし、`KARAOKE_RESERVATION_CANCELED` の存在を保証する。Provider call開始後または`SENT`後はconfirmationを取消さない
- **Subject:** `【{event_name}】カラオケ予約完了のお知らせ`
- **Template:** `karaoke-reservation-confirmation` v1
- **CTA:** `/mypage/karaoke/{reservation_ref}` (`PG-MYP-009`)
- **Retry:** Reservationを再生成せずNotificationだけをretry
- **Duplicate prevention:** `business_cause_key UNIQUE`
- **Trace:** `FR-EML-003,005〜011`, `FR-KRK-017〜027`, `BR-KRK-*`, `BR-NTF-*`, `KRK-CFM-*`, `PG-MYP-008〜010`

Required render context:

```ts
{
  event_name: string;
  order_ref: uuid;
  reservation_ref: uuid;
  confirmed_at: isoUtc;
  usage_start: isoUtc;
  usage_end: isoUtc;
  total: Money;
  slot_display_name: string | null;
}
```

---

## 12. `GOODS_PURCHASE_CONFIRMED`

- **Trigger:** `GOODS_PURCHASE` OrderのBusiness Confirmation成立
- **Business Cause:** `GOODS_PURCHASE_CONFIRMED:<order_ref>:CONFIRMED`
- **Recipient:** Order Customer Business Profile
- **Source:** `source_order_id = Order`; `source_reservation_id = NULL`
- **Generation:** Goods Allocation commit / Goods purchase entitlement成立後
- **Suppression:** 通常自動suppressionなし。後のRefundは別通知で表現する
- **Subject:** `【{event_name}】グッズ購入完了のお知らせ`
- **Template:** `goods-purchase-confirmation` v1
- **CTA:** `/mypage/orders/{order_ref}` (`PG-MYP-004`)
- **Retry:** Goods在庫 / Handoff stateを再実行しない
- **Duplicate prevention:** `business_cause_key UNIQUE`
- **Trace:** `FR-EML-004,006〜011`, 関連 `FR-GDS-*`, `BR-GDS-*`, `BR-NTF-*`, `PAY-CFM-*`, `PG-MYP-004`, `PG-MYP-011〜012`

Required render context:

```ts
{
  event_name: string;
  order_ref: uuid;
  confirmed_at: isoUtc;
  total: Money;
  goods_items: Array<{
    goods_name: string;
    quantity: positiveInteger;
  }>;
  handoff_instructions: string | null;
}
```

---

### 12.1 `ENTRY_GOODS_PURCHASE_CONFIRMED`

- **Trigger:** `ENTRY_GOODS_PURCHASE` OrderのBusiness Confirmation（`PAY-CFM-012〜014`）で、全Entry Ticketと全Goodsの必須効果が成立。
- **Business Cause:** `ENTRY_GOODS_PURCHASE_CONFIRMED:<order_ref>:CONFIRMED`。`source_order_id=Order`, `source_reservation_id=NULL`。
- **Recipient:** Order Customer Business Profile。1つのOrder確認に1つのNotification Request／1通だけを生成し、単独Entry／Goods通知は重ねて生成しない。
- **Template / subject:** `entry-goods-purchase-confirmation` v1、`【{event_name}】チケット・グッズ購入完了のお知らせ`。
- **Context:** 共通変数に `order_ref`, `confirmed_at`, Order全体の `total: Money`, 全 `entry_items: [{ offering_name, quantity }]`, 全 `goods_items: [{ goods_name, quantity }]`, `handoff_instructions: string | null` を含む。両Item配列は各1件以上で、Orderの全明細・数量と一致させる。
- **CTA:** `/mypage/orders/{order_ref}` (`PG-MYP-004`)。
- **Safety:** 全体確定後に生成し、欠落明細／不整合な合計ならrenderを失敗させ部分内容を送らない。raw QRを含めず、既存のrecipient authority／template pin／Provider idempotencyを適用する。
- **Retry / suppression:** 同じBusiness Causeと `business_cause_key UNIQUE` で再導出し、Notificationだけを再処理する。Order／Ticket／Goodsを再実行しない。確認はhistorical eventなので通常自動cancelせず、返金は既存の別通知とする。
- **Trace:** `FR-EML-002,004,006〜011`, `FR-CRT-008〜009`, `BR-ORD-013,015`, `DI-030-013`。

## 13. `KARAOKE_RESERVATION_CANCELED`

- **Trigger:** `SPEC-090` の正規Reservation cancellationで `CONFIRMED -> CANCELED` がcommit
- **Business Cause:** `KARAOKE_RESERVATION_CANCELED:<reservation_ref>:CANCELED`
- **Recipient:** Reservation Owner Business Profile
- **Source:** `source_reservation_id` 必須、related Orderが解決可能なら `source_order_id` も設定
- **Generation:** cancellation transactionの正常commit boundary
- **Suppression:** cancellation自体がhistorical eventのため通常suppressionなし
- **Subject:** `【{event_name}】カラオケ予約取消のお知らせ`
- **Template:** `karaoke-reservation-cancellation` v1
- **CTA:** `/mypage/karaoke/{reservation_ref}` (`PG-MYP-009`)
- **Retry:** Reservation / Ticket cancellationを再実行しない
- **Duplicate prevention:** `business_cause_key UNIQUE`
- **Trace:** `FR-EML-005〜011`, `FR-KRK-024〜026`, `FR-ADM-020〜021`, `KRK-CAN-*`, `BR-NTF-*`

Required render context:

```ts
{
  event_name: string;
  reservation_ref: uuid;
  canceled_at: isoUtc;
  usage_start: isoUtc;
  usage_end: isoUtc;
  cancellation_reason_label: string | null;
}
```

`cancellation_reason_label` はserver-side allowlist reason codeから生成した表示文だけを許可し、Administratorの自由記述noteをそのままEmailへ埋め込まない。

---

## 14. `ORDER_REFUND_SUCCEEDED`

- **Trigger:** `SPEC-070` の正規full Refund Recordが `SUCCEEDED`
- **Business Cause:** `ORDER_REFUND_SUCCEEDED:<order_ref>:FULL_REFUND_SUCCEEDED`
- **Recipient:** Order Customer Business Profile
- **Source:** `source_order_id = Order`; Reservationが関連していてもsource Reservation必須とはしない
- **Generation:** Refund RecordのProvider successをBusiness Databaseへ永続化したcommit boundary
- **Suppression:** 通常suppressionなし
- **Subject:** `【{event_name}】返金完了のお知らせ`
- **Template:** `order-refund-succeeded` v1
- **CTA:** `/mypage/orders/{order_ref}` (`PG-MYP-004`)
- **Retry:** Refund API / Stripe refundを再実行しない
- **Duplicate prevention:** 通常full refundが1 Orderにつき最大1件という`SPEC-070`の境界 + `business_cause_key UNIQUE`
- **Trace:** `FR-EML-005〜011`, `FR-ADM-006,020〜021`, `PAY-RFD-*`, `BR-NTF-*`, `PG-MYP-004`

Required render context:

```ts
{
  event_name: string;
  order_ref: uuid;
  refunded_at: isoUtc;
  refunded_total: Money;
}
```

本通知はFinancial Refund完了を通知する。Ticket / Reservation / Goods Handoffの現在状態が同時に取消済みであると推測して本文へ断定してはならない。

---

# Part IV — Recipient Resolution

## 15. Recipient authority

Notification Requestは `recipient_profile_id` を必須とする。

workerは次の順序でrecipientを解決する。

1. `recipient_profile_id` から `app.business_profiles` を取得する。
2. `business_profiles.auth_subject` を取得する。
3. `SPEC-100 §5.1` の `auth_read.identity_directory` を専用server DB roleでAuth Subjectにより完全一致lookupする。
4. Auth userのcurrent primary Emailを取得する。
5. Email確認済み状態をserver-sideで確認する。
6. verified Emailが取得できた場合だけRecipient Snapshotとして保存する。

**EML-RCP-001:** Client supplied Email、Profile display field、Stripe Customer Emailをrecipient authorityとして使用しない。

**EML-RCP-002:** Directory lookupはserver-sideで行い、API / Email Worker以外へ読取権限を与えない。元の認証table、Credential、Sessionへのアクセスや認証dataの直接更新を許可しない。DB credentialをBrowserへ渡さない。未確認のNeon service-role Admin APIに依存しない。

### 15.1 Verified Email

Business Notificationのrecipientに使用できるのは、Neon Auth上でcurrent Emailが存在し、Email確認済みであることをserver-sideで確認できる場合だけとする。

Email未確認、Email不存在の場合、元Business Transactionは変更せずNotificationを `FAILED_RETRYABLE` とし、Delivery Jobを `BLOCKED` にする。

### 15.2 Recipient Snapshot timing

Recipient Snapshotは**初回Provider callより前、初回worker処理時**に確定する。

- Notification Request生成時にはNeon Auth network callを行わない。
- 初回worker処理前にUserがEmailを変更し、その新Emailが確認済みなら新しいcurrent Emailをsnapshotする。
- Snapshot確定後の自動retryは同じsnapshotを使用する。

**EML-RCP-003:** 自動retryのたびにcurrent Emailを引き直して宛先を暗黙に変更しない。

理由は、Unknown Provider Result時に「旧addressへ受理済みかもしれない通知」を別addressへ重複送信することを避けるためである。

### 15.3 Email変更後のmanual recovery

Administrator retryは原則 `recipient_mode = "SNAPSHOT"` とする。

`recipient_mode = "CURRENT_VERIFIED"` は以下をすべて満たす場合だけ許可する。

- Notification State = `FAILED_RETRYABLE`
- Delivery Job = `BLOCKED`
- 最終failureが `RECIPIENT_UNAVAILABLE` または `PROVIDER_PERMANENT_RECIPIENT`
- Provider Acceptance済みattemptが存在しない
- Unknown Provider Resultが存在しない
- current Neon Auth Emailがverified

この場合、JobのRecipient Snapshotをcurrent verified Emailへ更新し、snapshot revisionをincrementしたうえで新しいDelivery Attemptを作る。

**EML-RCP-004:** Unknown Provider Resultがある状態でrecipient snapshotを変更してはならない。

### 15.4 Auth Identity deleted / inaccessible

- Auth Subjectが明確に存在しない: Notification `FAILED_RETRYABLE` + Job `BLOCKED`、failure=`AUTH_IDENTITY_NOT_FOUND`
- Auth Service一時障害: Notification `FAILED_RETRYABLE` + Job `READY`、failure=`AUTH_LOOKUP_TEMPORARY`
- Business Profile row自体が存在しない / relation破損: Notification `FAILED_RETRYABLE` + Job `BLOCKED`、Consistency Review対象

いずれもOrder / Ticket / Reservation / Goods / Refundを変更しない。

---

# Part V — Template Contract

## 16. Template ID / versioning

TemplateはReact Email componentとして次のID / versionを持つ。

```text
entry-purchase-confirmation@1
karaoke-reservation-confirmation@1
goods-purchase-confirmation@1
entry-goods-purchase-confirmation@1
karaoke-reservation-cancellation@1
order-refund-succeeded@1
```

Template versionはDelivery Job生成時にpinする。

- 既存JobのTemplate versionをdeploy後に自動更新しない。
- 文意・required variables・layout sectionの意味変更はversionをincrementする。
- typo / styleだけの変更でも既存pending jobを別versionへ暗黙migrationしない。
- version migrationを行う場合は明示的なdata migration / recovery operationとする。

**EML-TPL-001:** `notification_type` と `template_id/version` のmappingはserver source codeのexhaustive mapとZod discriminated unionで管理し、未知Typeをdefault Templateへ流さない。

---

## 17. 共通render contract

### 17.1 Required common variables

全Templateは少なくとも次を受ける。

```ts
{
  event_name: string;
  app_base_url: url;
}
```

`app_base_url` はserver-side deployment configurationから得る。`render_context`へ固定保存しなくてよい。

### 17.2 Timestamp formatting

Business contentの日時表示は `Asia/Tokyo` に変換し、次の形式をcanonicalとする。

```text
{YYYY}年{M}月{D}日 {HH}:{mm}（JST）
```

DB / API上のabsolute timestampはUTC ISO 8601を維持する。

### 17.3 Money formatting

- Canonical inputはminor unitのdecimal string / BigInt + ISO currency code。
- floating pointでamountを計算しない。
- currencyのfraction digitを `Intl.NumberFormat('ja-JP', { style: 'currency', currency })` のresolved currency digitsから取得し、BigIntを安全にmajor-unit表記へ変換する。
- 未対応currencyはrender failureとし、推測して`¥`等を付けない。

### 17.4 Missing / invalid context

各Templateの`render_context`をZodでvalidateしてからReact Email renderを行う。

required valueが欠落 / 型不正 / unsupported currency / invalid timestampの場合:

1. Provider callを行わない。
2. Delivery Attemptを `PERMANENT_FAILURE`、failure stage=`RENDER` とする。
3. Notificationを `FAILED_RETRYABLE` とする。
4. Jobを `BLOCKED` とする。
5. source Order / Reservationを対象にConsistency Reviewを作成する。

**EML-TPL-002:** missing contextを空文字、`不明`、架空値へ自動補完して送信しない。

### 17.5 HTML safety

- React Emailの通常text node escapingを使用する。
- user-controlled / operator-controlled stringへ `dangerouslySetInnerHTML` を使用しない。
- URLはserver-sideで既存Routeから構築する。
- arbitrary HTML、Markdown raw HTMLをTemplate variableとして受けない。
- Administrator自由記述noteをそのままEmail本文へ出さない。

---

## 18. Template本文 — Entry Ticket Purchase Confirmation

### 18.1 Subject

```text
【{event_name}】入場チケット購入完了のお知らせ
```

### 18.2 Preheader

```text
入場チケットの購入が完了しました。購入内容はマイページから確認できます。
```

### 18.3 HTML / plain-text共通本文

```text
{event_name} へのお申し込みありがとうございます。
入場チケットの購入が完了しました。

■ ご注文
注文番号: {order_ref}
購入確定日時: {confirmed_at_jst}

■ 購入内容
{entry_items_lines}

合計: {formatted_total}

入場チケットとQRはマイページからご確認ください。
メール内にはQRそのものを掲載していません。

[購入内容を確認する]
{app_base_url}/mypage/orders/{order_ref}

このメールが届かなかった場合でも、購入の成立状態はマイページに表示されるBusiness Database上の状態が基準です。
本メールは送信専用の場合があります。お問い合わせ方法はイベントサイトの案内をご確認ください。
```

`entry_items_lines` は `・{offering_name} × {quantity}` の繰り返しとする。

---

## 19. Template本文 — Karaoke Reservation Confirmation

### 19.1 Subject

```text
【{event_name}】カラオケ予約完了のお知らせ
```

### 19.2 Preheader

```text
カラオケ予約が確定しました。予約時刻とQRはマイページから確認できます。
```

### 19.3 本文

```text
{event_name} のカラオケ予約が完了しました。

■ ご予約
予約番号: {reservation_ref}
利用日時: {usage_start_jst} 〜 {usage_end_jst}
{slot_display_name_line}
注文番号: {order_ref}
購入確定日時: {confirmed_at_jst}
合計: {formatted_total}

当日の受付に使用するKaraoke QRはマイページから表示してください。
QRのraw tokenは本メールには掲載しません。

[予約内容を確認する]
{app_base_url}/mypage/karaoke/{reservation_ref}

予約の現在状態、受付可否、QRの有効性はマイページおよび当日のBusiness Database上の状態が基準です。
```

`slot_display_name` がnullの場合、その行自体を表示しない。

---

## 20. Template本文 — Goods Purchase Confirmation

### 20.1 Subject

```text
【{event_name}】グッズ購入完了のお知らせ
```

### 20.2 Preheader

```text
グッズの購入が完了しました。購入内容と会場受け取り案内をご確認ください。
```

### 20.3 本文

```text
{event_name} のグッズをご購入いただきありがとうございます。
ご注文の購入処理が完了しました。

■ ご注文
注文番号: {order_ref}
購入確定日時: {confirmed_at_jst}

■ 購入内容
{goods_items_lines}

合計: {formatted_total}

■ 受け取りについて
本システムのグッズ履行方式は会場受け取りです。
{handoff_instructions_or_fallback}

[購入内容を確認する]
{app_base_url}/mypage/orders/{order_ref}

購入内容と受け渡しの現在状態はマイページから確認できます。
```

`handoff_instructions` が設定されている場合はserver-side snapshotを表示する。nullの場合は次を表示する。

```text
受け取り場所・時間などの最新案内は、マイページまたはイベントサイトの案内をご確認ください。
```

---

### 20.4 Template本文 — Combined Purchase Confirmation

```text
{event_name} のご購入ありがとうございます。
購入処理が完了しました。

注文番号: {order_ref}
購入確定日時: {confirmed_at_jst}

■ 入場チケット
{entry_items_lines}

■ グッズ
{goods_items_lines}

ご注文全体の合計: {formatted_total}

■ グッズの受け取り
{handoff_instructions_or_fallback}

購入内容・チケット・受け渡しの現在状態はマイページで確認できます。
[購入内容を確認する]
{app_base_url}/mypage/orders/{order_ref}
```

会場受け取りの既定案内は§20と共通とし、両種別の明細を区別して表示する。明細の金額を表示する場合もOrder Snapshotだけを使用し、全体合計を片側の購入額として表示しない。

## 21. Template本文 — Karaoke Reservation Cancellation

### 21.1 Subject

```text
【{event_name}】カラオケ予約取消のお知らせ
```

### 21.2 Preheader

```text
カラオケ予約の取消が確定しました。現在状態はマイページから確認できます。
```

### 21.3 本文

```text
{event_name} のカラオケ予約が取り消されました。

■ 対象予約
予約番号: {reservation_ref}
予約していた利用日時: {usage_start_jst} 〜 {usage_end_jst}
取消日時: {canceled_at_jst}
{cancellation_reason_line}

[予約の現在状態を確認する]
{app_base_url}/mypage/karaoke/{reservation_ref}

返金が伴う場合、金融上の返金完了は別途Order / Refundの現在状態に従います。
予約取消メールだけを根拠に返金済みとは判断しないでください。
```

`cancellation_reason_label` がnullの場合は理由行を表示しない。

---

## 22. Template本文 — Full Refund Succeeded

### 22.1 Subject

```text
【{event_name}】返金完了のお知らせ
```

### 22.2 Preheader

```text
対象注文の返金処理が完了しました。注文の現在状態はマイページから確認できます。
```

### 22.3 本文

```text
{event_name} のご注文について、返金処理が完了しました。

■ 返金対象
注文番号: {order_ref}
返金完了日時: {refunded_at_jst}
返金額: {formatted_refunded_total}

[注文の現在状態を確認する]
{app_base_url}/mypage/orders/{order_ref}

このメールは金融上の返金完了をお知らせするものです。
Ticket、Karaoke Reservation、Goods受け渡し等の現在状態は、それぞれマイページに表示されるBusiness Database上の状態をご確認ください。
```

---

# Part VI — Email Link Contract

## 23. Link destination

Email CTAは `SPEC-050` の既存Routeだけを使用する。

| Notification Type | Page | Route |
|---|---|---|
| `ENTRY_PURCHASE_CONFIRMED` | `PG-MYP-004` | `/mypage/orders/{order_ref}` |
| `KARAOKE_RESERVATION_CONFIRMED` | `PG-MYP-009` | `/mypage/karaoke/{reservation_ref}` |
| `GOODS_PURCHASE_CONFIRMED` | `PG-MYP-004` | `/mypage/orders/{order_ref}` |
| `ENTRY_GOODS_PURCHASE_CONFIRMED` | `PG-MYP-004` | `/mypage/orders/{order_ref}` |
| `KARAOKE_RESERVATION_CANCELED` | `PG-MYP-009` | `/mypage/karaoke/{reservation_ref}` |
| `ORDER_REFUND_SUCCEEDED` | `PG-MYP-004` | `/mypage/orders/{order_ref}` |

**EML-LNK-001:** Email linkへInternal bigint IDを使用しない。

**EML-LNK-002:** Public Referenceを知ることはAuthorizationではない。Mypage routeは `SPEC-060` / `SPEC-110` のowner-safe lookupを必須とする。

**EML-LNK-003:** QR raw token、Neon token、Stripe secret、Checkout Session secretをEmail URLへ埋め込まない。

**EML-LNK-004:** `app_base_url` はserver-side deployment configurationから取得し、Client入力hostをそのままEmail linkへ反映しない。

---

# Part VII — ZeptoMail Integration

## 24. ZeptoMail API boundary

Business Email ProviderはZoho ZeptoMail（2026年9月以降はZoho CPaaSの名称でも提供される。以下ZeptoMail）とする（`UCR-120-001`）。

アカウントのData Centerは日本（JP）である。これは運営がアカウント登録時に選んだ外部事実である（2026-12-09確認）。Data Centerごとに異なるhost等の値は §24.1 の設定で与え、codeに埋め込まない。

Canonical call boundary:

```text
Email Worker
  -> recipient snapshot / render validation
  -> ZeptoMail Send Mail API
  -> provider acceptance result
  -> Business Database persistence
```

ZeptoMailのSend Mail token、SMTP password、Webhook Authentication KeyはMail Agent（以下Agent）単位である。Send Mail tokenはserver-only Secretとする。

**EML-RSD-003:** Business Notificationは、Environmentごとに業務通知専用のAgentを使う。Neon AuthのSMTP（§5）と同じAgent、および他のEnvironmentと同じAgentを使わない（`SPEC-180` `INF-ENV-002`、§18.1）。Agentの数と名前は運営が決める外部事実であり、本書で捏造しない（`OPEN-MAIL-8`）。

### 24.1 Server configuration

以下をserver-only configurationとする。

- `ZEPTOMAIL_SEND_MAIL_TOKEN`: required。業務通知用AgentのSend Mail token（Secret）
- `ZEPTOMAIL_API_BASE_URL`: required。AgentのData Centerに対応するZeptoMail APIの `https` origin（Secretではない）。値は業務通知用AgentのAPI Setupの画面に表示されるhostから設定し、公開資料の例示のhostを使わない。2026-12-09のS-1では、JPのAgentの画面に `https://cpaas.zoho.jp` が表示され、公開資料の例示（`api.zeptomail.com`）とは異なった（`OPEN-MAIL-1` 確認済み）
- `EMAIL_FROM`: required。ZeptoMailでドメイン認証済みのsenderをproject owner / deployment environmentが設定
- `EMAIL_REPLY_TO`: optional。未設定ならReply-Toを省略
- `ZEPTOMAIL_WEBHOOK_AUTH_KEY`: webhook利用時required。業務通知用AgentのWebhookに設定したAuthentication Key（Secret）
- `ZEPTOMAIL_WEBHOOK_AUTH_KEY_PREVIOUS`: optional。Authentication Keyの入れ替え中だけ置く旧key（Secret。最大24時間。§28、`SPEC-180` §29）
- `EXPECTED_ZEPTOMAIL_MAILAGENT_KEY`: webhook利用時required。業務通知用Agentの識別子（`mailagent_key`）。Secretとしては扱わない（§28 `EML-WHK-002`、`OPEN-MAIL-4`）
- `APP_BASE_URL`: Email CTAのorigin

Provider Result Lookup（Email Logs API）は使わないため、そのcredential（OAuth）を定義しない（§28.3、G-d10。利用者の決定、2026-12-21）。

外部契約事実である実際のsender address / verified domain / Agent / hostを本仕様で捏造しない。

**EML-RSD-001:** `EMAIL_FROM` / `EMAIL_REPLY_TO` をClient requestから受け取らない。

### 24.2 Provider request

ZeptoMail Send Mail request（`POST /v1.1/email`）は少なくとも次を含む。`Authorization` headerは `Zoho-enczapikey <ZEPTOMAIL_SEND_MAIL_TOKEN>` とする（管理画面では「API Key」と表示される。`OPEN-MAIL-1` 確認済み）。

- `from` = `EMAIL_FROM`
- `to` = `[recipient_email_snapshot]`（1件）
- `subject`
- `htmlbody`: React Email render済みHTML
- `textbody`: plain text fallback
- `reply_to` = `EMAIL_REPLY_TO` when configured
- `client_reference` = Provider Correlation Key（§25）
- `track_opens` = false、`track_clicks` = false

一通知一recipientを基本とし、複数recipientへのbatch sendへ変換しない。Notification type、notification ref等をProviderへの追加の相関情報として送らない。相関は `client_reference` だけで行う。

**EML-RSD-004:** open / click trackingを有効にしない。Business requirementがなく、privacy上不要なためである（§27、`SPEC-140`）。

### 24.3 HTTP timeout

ZeptoMail Send Mail APIの1回のserver request deadlineは **10秒** とする。

- 10秒以内にProvider Acceptanceを安全に確認できない場合はUnknown Provider Resultとして扱う。
- HTTP client / SDKの自動retryを無効にする。1 Delivery AttemptでSend Mail APIを呼ぶのは1回だけである（§25 `EML-IDM-002`）。

### 24.4 Provider acceptance

ZeptoMailがsuccess response（2xx）と `request_id` を返した場合、Provider Acceptance候補とする。`request_id` を `provider_message_id` に保存する（§40）。2xxでも `request_id` を読めない場合はUnknown Provider Resultとする。

2026-12-09のS-1で観測した成功応答は **HTTP 201** で、bodyのtop-levelに `request_id` があり、`data[].code` は `EM_104`（Email request received）であった。message IDと `client_reference` は応答に含まれない（`OPEN-MAIL-1` 確認済み）。Provider Acceptanceは「ZeptoMailが受理した」ことであり、受信者への配送を意味しない（受理後に配送されなかった例は `OPEN-MAIL-7`）。

Business Databaseへの `provider_message_id` / attempt result / Notification `SENT` 永続化が成功して初めてlocal処理を完了とする。

DB persistが失敗した場合は「Providerは受理済みかもしれないがlocal result未保存」であり、Unknown Provider Result recoveryへ進む。

---

## 25. Provider correlation

ZeptoMailの公開仕様（2026-11-17閲覧）には、Email APIのIdempotency Key等、同じrequestの重複送信を抑止する機能の記載がない。S-4で、同じ `client_reference`・同じ内容のrequestを2回送ると、2回とも `201` で別々の `request_id` が返り、2通届いた。同じ `client_reference` で内容を変えても拒否されなかった（`OPEN-MAIL-3`）。本書はProvider側の重複送信抑止を前提にしない（`UCR-120-001`）。

Canonical Provider Correlation Key:

```text
r39x-email/<delivery_job_public_ref>/<attempt_no>
```

- 1 Delivery Attemptにつき1key。Attempt作成時に決め、provider call前に永続化する
- ZeptoMailの `client_reference` として送る
- keyはUUIDの `delivery_job_public_ref` と10進数の `attempt_no` からなり、60文字に満たず、英小文字・数字・`-`・`/` だけを使う。S-3で、ZeptoMailは257文字までの `client_reference` と `/ - _ . :` を含む値を受理し、Webhookに同じ値のまま載せた。512文字以上は `413` で拒否した（`OPEN-MAIL-2`、§26）
- keyはProviderでの重複送信を防がない。重複送信は `EML-IDM-002` の規則だけで防ぐ

**EML-IDM-001:** provider call後、same AttemptのProvider Correlation Key、recipient、subject、HTML、text、Fromを変更しない。

**EML-IDM-002:** 1 Delivery AttemptでSend Mail APIを2回以上呼ばない。Provider Resultが不明（Unknown）なAttemptについて、同じkey・新しいkey・新しいAttemptのいずれでも、自動・Administrator操作のいずれでも再送しない。結果は §28.3 の照合だけで確定する。

### 25.1 Unknown Result resolution window

Unknown Provider Resultの自動照合は、初回provider callから **22時間** で止める（cadenceは `SPEC-150` `REL-EML-009`）。

22時間でProvider Acceptanceを確定できない場合:

1. 新しいAttempt / Provider Correlation Keyを作らない。
2. Notificationは `FAILED_RETRYABLE` を維持する。
3. Jobを `BLOCKED` とする。
4. source Order / Reservationを対象に `EML_PROVIDER_RESULT_UNRESOLVED` Consistency Reviewを作成する。
5. Administratorによるblind resendを禁止する。

22時間の後に、そのAttemptに一致した署名検証済みのWebhook receiptが見つかった場合は、Administratorが `SPEC-110` `API-ADM-REC-006` で照合し、`SENT` / `CLOSED` へ進める（§28.3 の「`BLOCKED` のJobの照合」。利用者の決定、2026-12-23）。自動では適用しない。

v2.3.0までの23時間safe cutoffは、ResendのIdempotency Key保持期間（24時間）を根拠にしていたため削除した。22時間は、自動照合を止めてReviewへ回す時点として維持する（`UCR-120-001`）。

### 25.2 Business DB restore後の送信

Business DBを過去の時点へ復元した場合（`SPEC-180` §67）、復元点より後のprovider call・Attempt・Webhook receiptは、復元したDBに残らない。ZeptoMailには重複送信の抑止がなく（§25）、Provider Result Lookupも使わない（§28.3）ため、復元したDBの状態だけからは、あるNotificationを復元点より後に送ったかを判定できない。そのため、復元したDBでは次を行う。

1. Email Workerと §8.4 の生成漏れrecovery（`SPEC-150` §54）は、2〜4が完了するまで起動しない（Jobをclaimせず、Notification Requestを補完しない）。
2. `CLOSED` 以外のすべてのJob（`READY` / `CLAIMED` / `UNKNOWN_RESULT` / `BLOCKED`）を `BLOCKED` とし、Notificationが `PENDING` なら `FAILED_RETRYABLE` とし、Jobの `last_failure_class` を `RESTORE_UNVERIFIED`（復元点より後の送信を確かめていない印。5と §36 の `API-ADM-EML-004` が参照する）とする。そのJobにresult `PREPARED` のAttemptがあれば、`provider_called_at` の有無によらず、resultを `UNKNOWN` とする。Provider Correlation KeyはAttemptの作成時に保存されており（§40）、復元点より後にそのkeyで送信されていたおそれがあるためである（§31.1・§31.2 と同じく、送信を始めた可能性があるAttemptはUnknownとして扱う）。新しいAttempt / Provider Correlation Keyを作らない。
3. 復元したDBにcommit済みのsource Business stateについて、§8.4 の検出を1回行う。欠けているNotification Requestを補完する場合は、Jobを作った同じtransactionでJobを `BLOCKED`（`last_failure_class='RESTORE_UNVERIFIED'`）、Notificationを `FAILED_RETRYABLE` とする。復元点より前の業務事象の通知は、復元点より後に補完・送信されていたおそれがあり、その記録は復元したDBに残らないためである。
4. 2・3で `BLOCKED` とした各Jobのsource Order / Reservationを対象に `EML_PROVIDER_RESULT_UNRESOLVED` Consistency Reviewを作る。同じ対象のunresolved Caseが既にあれば増やさない。
5. 自動の送信・retryをしない。Administratorは、Reviewで復元点より後にそのNotificationを送っていないことを確かめた場合だけ（例: ZeptoMailの管理画面の送信の記録）、`API-ADM-EML-004` に `restore_unsent_confirmed: true` を指定してretryしてよい。`last_failure_class='RESTORE_UNVERIFIED'` のJobでは、同APIはこの指定がなければ `409 NOTIFICATION_NOT_RETRYABLE_NOW` で拒否する（利用者の決定、2026-12-23）。`API-ADM-EML-005` のcancelも同じく、`restore_unsent_confirmed: true` の指定がなければ `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` で拒否する（§34.2）。送っていた、または送ったかを確かめられない場合は、retryもcancelもせず、Jobを `BLOCKED`、Notificationを `FAILED_RETRYABLE` のまま、Caseをunresolvedのまま残す。送っていたことを記録する操作は設けない（その後、そのAttemptに一致した署名検証済みのreceiptが見つかれば、`API-ADM-REC-006` で照合できる）。同APIのpreconditionはそのまま適用し、result `UNKNOWN` のAttemptが残るJobはretryできない（`EML-IDM-002`）。そのJobは、そのAttemptに一致した署名検証済みのWebhook receiptがあれば、`SPEC-110` `API-ADM-REC-006` で照合する（§28.3 の「`BLOCKED` のJobの照合」）。

復元点の時点で送られていなかったNotificationも、自動では送らない。重複送信を避けることを、送信の遅れより優先する（M-1 案A）。2〜4の完了後に起動した §8.4 のrecoveryは、通常どおり補完してよい。復元したDBのsource Business stateの通知は3で補完済みであり、その後に欠けているのは復元後にcommitされた業務事象の通知だけである。

---

## 26. Provider response classification

| Provider / Network outcome | Local classification | Notification | Job | Retry |
|---|---|---|---|---|
| 2xx + `request_id` | `ACCEPTED` | `SENT` | `CLOSED` | 不要 |
| 2xxだが `request_id` を読めない | `UNKNOWN` | `FAILED_RETRYABLE` | `UNKNOWN_RESULT` | 再送しない。§28.3の照合のみ |
| rate limit応答でrequest未受理が明確 | `RETRYABLE_FAILURE` | `FAILED_RETRYABLE` | `READY` | backoff後、新Attempt可 |
| network timeout / connection reset | `UNKNOWN` | `FAILED_RETRYABLE` | `UNKNOWN_RESULT` | 再送しない。§28.3の照合のみ |
| 5xx | `UNKNOWN` | `FAILED_RETRYABLE` | `UNKNOWN_RESULT` | 再送しない。§28.3の照合のみ |
| 認証・設定の拒否（401、403等） | `PERMANENT_FAILURE` | `FAILED_RETRYABLE` | `BLOCKED` | config修復後のみ |
| `client_reference` の拒否 | `PERMANENT_FAILURE` | `FAILED_RETRYABLE` | `BLOCKED` | implementation修復後のみ |
| invalid / suppressed recipientをProvider request時に明確拒否 | `PERMANENT_FAILURE` | `FAILED_RETRYABLE` | `BLOCKED` | recipient recovery後manual retry可 |
| other deterministic request validation 4xx | `PERMANENT_FAILURE` | `FAILED_RETRYABLE` | `BLOCKED` | cause修復後のみ |
| 上の行への対応が確定していない応答 | `UNKNOWN` | `FAILED_RETRYABLE` | `UNKNOWN_RESULT` | 再送しない。§28.3の照合のみ |

network timeoutを未受理とみなさないのは、S-4で、接続を確立した後40 msでclient側が打ち切った（client側は timeout）requestを、ZeptoMailが受理して配送したためである。このとき、Delivered のWebhookに送信時の `client_reference` と、clientが受け取れなかった `request_id` が載り、§28.2 の1で照合できた。新しい接続の確立中（50・200・500 ms）に打ち切ったrequestは届かなかったが、本書は打ち切りの時点で区別せず、どちらも `UNKNOWN` とする（`OPEN-MAIL-3`）。

ZeptoMailのerror code（`TM_` で始まるcode等）・HTTP statusと上表の行の対応、rate limit応答の形は `OPEN-MAIL-3` で確定する。確定していない応答は最後の行（`UNKNOWN`）で扱う。

error responseの形は `{"error": {"code", "details": [{"code", "message", "target"}], "message", "request_id"}}` である（`target` と `request_id` は無いことがある。`OPEN-MAIL-1` 確認済み）。分類にはtop-levelの `error.code` とHTTP statusを使う。S-1（2026-12-09）とS-3で観測した対応は次のとおり。

| 観測した応答 | 上表の行 |
|---|---|
| 401、`error.code` = `TM_4001`（Access Denied。不正なSend Mail token。`request_id` なし） | 認証・設定の拒否 |
| 400、`error.code` = `TM_3201`（Mandatory Field missing。`details[].target` が欠けたfield） | other deterministic request validation 4xx |
| 413、`error.code` = `TM_8001`（Size Exceeded。`details[].code` = `SM_129`、`details[].target` = `client_reference`。S-3） | `client_reference` の拒否（`target` が他のfieldのときは other deterministic request validation 4xx） |

S-8で、存在しない宛先（`.invalid` のdomain、null MXのdomain、存在しないmailbox）も、ZeptoMailの抑制リストにある宛先も、Send Mail APIは `201` で受理し、2〜3秒後にHard bounceのWebhookで知らせた。ZeptoMailでは「invalid / suppressed recipientをProvider request時に明確拒否」の行に当たる応答は観測されておらず、これらは受理の後のProvider Delivery Event（§28.4）になる。この行は、別の応答が見つかった場合に備えて残す（`OPEN-MAIL-7`）。

成功応答には `x-ratelimit-*` / `retry-after` 等のrate limit headerがなかった。S-9で応答26件（成功・error）を調べても、rate limit・残量・`Retry-After` に当たるheaderはなく、公開資料にもrate limitの記載がなかった。`429` は誘発していないため、rate limit応答の形と値は未確認である（`OPEN-MAIL-3`）。確認できるまで、rate limitとみられる応答も、request未受理が明確でなければ上表の最後の行（`UNKNOWN`）で扱う。

**EML-RSD-002:** 5xx / timeoutを「送られていない」と仮定して再送しない（同じProvider Correlation Keyでも新しいkeyでも）。

---

# Part VIII — ZeptoMail Webhook

## 27. Webhook採用

本システムはProvider Delivery Eventの追跡とUnknown Provider Resultの照合のため、業務通知用AgentのZeptoMail Webhookを使用する。

購読対象:

- Delivered
- Soft bounce
- Hard bounce
- Feedback loop（complaint）

Open / ClickはBusiness requirementがなくprivacy上不要なため購読しない。

ZeptoMailの公開仕様には、Resendの `email.sent` / `email.failed` / `email.delivery_delayed` / `email.suppressed` に相当するeventの記載がない。Provider Acceptanceを「送信受理」eventで確定できないため、§28.3 は配送結果のeventで照合する。Delivered eventのevent名は `delivered`（小文字）で、payloadは `OPEN-MAIL-4` に記録した（S-0、実際の送信1通）。Hard bounceのevent名は `hardbounce` で、payloadは `OPEN-MAIL-7` に記録した（S-5、2026-12-20）。画面からのテスト配信のsampleでは、Soft bounceのevent名は `softbounce`、Feedback loopは `fbl_compliant` である（S-6、2026-12-20）。Soft bounce / Feedback loopの実際の送信でのpayloadは `OPEN-MAIL-4` で確定する。

---

## 28. Webhook endpoint

### `API-WHK-EML-001` — ZeptoMail Webhook

- **Method:** `POST`
- **Path:** `/api/v1/webhooks/zeptomail`
- **Authentication:** Neon Authなし。ZeptoMail webhook signatureのみ
- **RPC export:** Browser向けHono RPCから除外
- **Body:** raw body（受信した未加工のbyte列）を署名検証完了前にparse / reserializeしない
- **Headers:** `producer-signature`（`ts=<epoch milliseconds>;s=<URL encodeされたBase64>;s-algorithm=HmacSHA256`）
- **Secret:** `ZEPTOMAIL_WEBHOOK_AUTH_KEY`（入れ替え中は `ZEPTOMAIL_WEBHOOK_AUTH_KEY_PREVIOUS` も）
- **Body limit:** 256 KiB
- **Success:** verified + processed / duplicate / safely ignored = `200`
- **Invalid signature / malformed signature input:** `400`
- **DB temporary failure:** `503` としProvider retryを許可

Signature verification（ZeptoMailの公開資料のsample（2026-11-17閲覧）と、S-0のテスト配信（2026-12-13）での照合に基づく）:

1. `producer-signature` を解析する。`ts` / `s` / `s-algorithm` の欠落・重複、`s-algorithm` が `HmacSHA256` 以外はmalformedとして `400` を返す。
2. `ts` がserver時刻より24時間を超えて過去、または300秒を超えて未来の場合は拒否する（`SPEC-140` `SEC-EML-013`）。ZeptoMailの再配信は最初の配信の `ts` と署名のまま届くため、過去側を24時間とする（`OPEN-MAIL-4`、G-d9。利用者の決定、2026-12-21）。
3. raw bodyのbyte列だけをHMAC-SHA256の入力とし（`ts` は入力に含めない）、keyはAuthentication Keyの文字列をUTF-8でencodeしたbyte列とする（Base64としてdecodeしない）。`s` をpercent-decode（`+` を空白に変えない）してからBase64 decodeした値（32 byte）と定数時間で比較する。
4. currentで一致しない場合、`ZEPTOMAIL_WEBHOOK_AUTH_KEY_PREVIOUS` が設定されているときだけpreviousで比較する。
5. どちらとも一致しなければ `400` を返す。

`ts` はMACの入力に含まれない（S-0で確認。画面からのテスト配信と、実際の送信のDeliveredで同じ方式で一致した）。`ts` の改ざんを署名で検出できないため、§28.1 のdedupeを必須とする。Authentication Keyを変えた後の新しい配信はnew keyで署名され、変える前に失敗した配信の再配信はold keyの署名のまま届く（S-6で確認）。そのため手順4のprevious keyによる比較が要る。Authentication Keyの長さ・文字種の制限は `OPEN-MAIL-5` で確定する。

Authentication Keyを設定すると、ZeptoMailは `producer-signature` のほかに `x-mac-algo` と `x-trans-secret` のheaderを付け、実際の送信のeventでは `subscription-key` のheaderも付ける（S-0）。`x-trans-secret` はAuthentication Keyそのものではなく、HMAC-SHA1とみられる20 byteの値だが、入力とkeyは未確認である。`x-trans-secret` と `subscription-key` は、値の性質を確認するまでSecretとして扱い、log・receipt・error・metricsに記録しない。`x-mac-algo`・`x-trans-secret`・`subscription-key` は認証の判定には使わない（`OPEN-MAIL-5`）。

**Rate limit:** 署名検証の前には、webhook source IPごとのburst / sustained ruleだけを評価する。`resend_webhook` のglobal rule（3,000/分）は、署名検証が成功した後、`webhook_request_id` のreceipt dedupe（DB access）の前に評価する（`SPEC-140` `SEC-ABU-030`）。無効署名のrequestはglobal counterを消費せず、超過時は `429 RATE_LIMIT_EXCEEDED`（Providerのretryを許可）を返してReceiptを作らない。class ID `resend_webhook` は歴史的な識別子であり、Provider名の意味を持たない（`UCR-120-001`、`SPEC-140` §68、`SPEC-110` §56.1）。

**EML-WHK-001:** raw bodyをparse → reserializeした値で署名検証してはならない。

**EML-WHK-002:** 署名検証済みpayloadの `mailagent_key` が `EXPECTED_ZEPTOMAIL_MAILAGENT_KEY` と一致しないeventは、Notification / Attemptへ適用せず、receiptを `processing_result='IGNORED'`、`event_type='AGENT_MISMATCH'` として記録する。このreceiptの `email_delivery_attempt_id`・`provider_message_id`・`provider_correlation_key` はNULLとし（別のAgentの値を照合に使える形で残さない）、§28.2 の照合、`SPEC-150` `REL-WHK-009` の再照合、§28.3（`SPEC-110` `API-ADM-REC-006` を含む）のいずれの根拠にもしない。

### 28.1 Webhook dedupe

1つのWebhook requestは `event_message` に複数のeventを載せうる（`OPEN-MAIL-4`。観測では1つだけ）。receiptは `event_message` の要素（event）ごとに1行とし、署名検証済みpayloadの `webhook_request_id` を `provider_event_key`、要素の位置（0から始まる番号）を `event_index` として、`app.email_provider_webhook_receipts` に `(provider_event_key, event_index)` でUNIQUE保存する（§41）。ZeptoMailの再配信は同じraw bodyで届くため（S-5）、同じeventは再配信でも同じ `event_index` になる。

- 1つのrequestの全要素のreceiptは、1つのDB transactionで保存する。同じ `provider_event_key` のreceiptが既にあれば、request全体をduplicateとする。
- `event_message` が1要素のrequestだけを適用の対象とし、そのevent名は `event_name` の唯一の要素とする（`event_name` も1要素であることを確かめる）。
- `event_message` または `event_name` が2つ以上の要素を持つrequestは、要素とevent名の対応がProviderの資料にも観測にもない（`OPEN-MAIL-4`）ため、どの要素もNotification / Attemptへ適用せず、各要素のreceiptを `processing_result='IGNORED'`、`event_type='UNPAIRED'` として保存する（`provider_correlation_key` と `provider_message_id` は §41 のとおり残す）。これを §28.3 の照合の根拠にしない。対応が確かめられたら、本書を改訂して適用の規則を定める。

duplicate receiptは既存処理結果を返し、Notification / Attemptを重複更新しない。ZeptoMailは再配信で同じ `webhook_request_id`・同じraw body・同じ `producer-signature` を送る（`OPEN-MAIL-4`、S-5で確認）。§28.3・§28.4 の適用は、Notification / Attemptの現在の状態を確かめてから行い、同じ事実を2回適用しても状態を重複して変えない。

### 28.2 Correlation

Webhook correlationは `event_message` の要素ごとに、その要素の値で次の順で行う。

1. `client_reference`（`event_message[i].email_info.client_reference`）が §25 の形式のProvider Correlation Keyであり、1つのAttemptの `provider_correlation_key` と完全一致する
2. `request_id`（`event_message[].request_id`）が `provider_message_id` と一致する。Webhookの `request_id` がSend Mail応答の `request_id` と同じ値であることは、`OPEN-MAIL-4` で確認した（2026-12-13、S-0、実際の送信1通）

複数Job / Attemptへ解決される場合は通常処理せずConsistency Reviewへ送る。どのAttemptにも一致しない場合はreceiptを `UNMATCHED` として記録する。

1つのAttemptに一致しても、そのJobが `CLAIMED`（provider callまたはその結果の保存の途中）で、§28.3・§28.4 のどちらも適用できない場合は、receiptに `email_delivery_attempt_id` を設定し、`UNMATCHED`（未適用）として記録する。Send Mail APIの応答の保存より先にWebhookが届くことがあり、そのreceiptが、応答を失ってUnknownになったAttemptの唯一の受理の証拠になりうるためである。このreceiptは、`SPEC-150` `REL-WHK-009` の再照合と、§28.3 の `REL-EML-009` のprobeで再評価する。

receiptには、照合に使う値を後から照合し直せる形で残す（§41）。`provider_message_id` には要素の `request_id` を、`provider_correlation_key` には要素の `client_reference` を、§25 の形式（`r39x-email/<UUID>/<10進数>`）に完全に合う場合だけ保存する。形式に合わない値は保存せずNULLとする（他のsystem・他のAgentの任意の文字列をDBに残さないため）。`UNMATCHED` のreceiptの再照合（`SPEC-150` `REL-WHK-009`）は、`email_delivery_attempt_id` が設定済みならそのAttemptで、未設定ならこの2列で本節の1・2を同じ順に行う。一致し、§28.3・§28.4 のどちらかを適用できたら、そのreceiptに `email_delivery_attempt_id` を設定し、§28.3・§28.4 を適用して `processing_result` を `PROCESSED` にする。

### 28.3 Unknown result reconciliation

Notificationが `PENDING` / `FAILED_RETRYABLE`、Jobが `UNKNOWN_RESULT`、AttemptがUnknown / unresolvedで、初回provider callから22時間（§25.1）を過ぎていないとき、次でProvider Acceptanceを一意に確立できた場合:

- 署名検証済みWebhookのDelivered / Soft bounce / Hard bounce / Feedback loop eventが、§28.2 の1でそのAttemptに一致した（配送結果のeventは、Providerがrequestを受理したことを前提にする）

- Attemptを `ACCEPTED`
- Notificationを `SENT`
- Jobを `CLOSED`

へ進めてよい。`provider_message_id` が未保存なら、確立に使ったeventの `event_message[].request_id` を保存する（Send Mail応答の `request_id` と同じ値であることは `OPEN-MAIL-4` で確認した。§28.2 の2）。

この条件（Job・Notification・Attemptの状態と22時間の期限）は、§30.1 のlock order `email_delivery_jobs -> notification_requests -> email_delivery_attempts` で行を取得した後に再検証してから適用する。Webhookの受信、§41 の `UNMATCHED` の再照合（`SPEC-150` `REL-WHK-009`）、`REL-EML-009` のprobe、`SPEC-110` `API-ADM-REC-006` のいずれから適用する場合も同じとする（`BLOCKED` のJobへの `API-ADM-REC-006` は、下の「`BLOCKED` のJobの照合」による）。

`REL-EML-009` の各probeは、そのAttemptに `email_delivery_attempt_id` または `provider_correlation_key` が一致する `UNMATCHED` のreceiptを探し、本節の条件で適用する。provider callの途中に届いて未適用のままのreceipt（§28.2）も、JobがUnknownへ移った後のprobeで適用される。

再検証の時点でJobが既に `BLOCKED`（§25.1 の22時間の期限を過ぎた、または §25.2 のrestore）であるか、Jobが `UNKNOWN_RESULT` のまま §25.1 の22時間の期限を過ぎている（期限の処理がまだ `BLOCKED` にしていない）のであれば、Attempt / Notification / Jobを変えない（G-d6。利用者の決定、2026-12-10）。receiptは、一致したAttemptを `email_delivery_attempt_id` に設定し、`processing_result='IGNORED'` として保存する。このreceiptは、§25.1 で作られた `EML_PROVIDER_RESULT_UNRESOLVED` Consistency Reviewが、同じAttemptのverified webhook receiptとして参照する根拠であり、自動では `SENT` / `CLOSED` へ進めない。Administratorが `SPEC-110` `API-ADM-REC-006` を明示的に実行した場合だけ、次の「`BLOCKED` のJobの照合」で適用する。

**`BLOCKED` のJobの照合（`API-ADM-REC-006` だけ）:** Jobが `BLOCKED`、Notificationが `FAILED_RETRYABLE` で、Jobにresult `UNKNOWN` のAttemptが残る（§25.1 の22時間の期限、または §25.2 のrestoreで `BLOCKED` になった）場合、22時間の期限によらず、本節の冒頭と同じeventでそのAttemptのProvider Acceptanceを一意に確立できたときは、Attemptを `ACCEPTED`、Notificationを `SENT`、Jobを `CLOSED` へ進めてよい（G-d6の変更。利用者の決定、2026-12-23）。

- 根拠にするのは、そのAttemptに §28.2 の1で一致した署名検証済みのreceipt（`email_delivery_attempt_id` がそのAttemptである `IGNORED` / `UNMATCHED`、または `provider_correlation_key` がそのAttemptの値と一致する `UNMATCHED`）だけとする。`event_type` が `UNPAIRED`（§28.1）・`AGENT_MISMATCH`（`EML-WHK-002`）のreceiptと、別のAttemptに一致したreceiptは使わない。
- §30.1 のlock orderで行を取得した後に、Job・Notification・Attemptの状態を再検証してから適用する。`provider_message_id` が未保存なら、本節の冒頭と同じく保存する。使ったreceiptが `UNMATCHED` なら、§28.2 のとおり `email_delivery_attempt_id` を設定して `PROCESSED` にする。`IGNORED` のreceiptは変えない。
- 確立できなければ何も変えず、Jobは `BLOCKED` のままとする。retryable pathへは戻さない。
- Webhookの受信、`SPEC-150` `REL-WHK-009` の再照合、`REL-EML-009` のprobeは、`BLOCKED` のJobへ適用しない（G-d6のうち、自動で適用しないことは変えない）。
- Consistency Review Caseは本照合で変えない。Caseは `SPEC-150` §53 のとおり `API-ADM-REC-007` のpost-verificationでresolveする。

ZeptoMailのEmail Logs API（Provider Result Lookup）は照合に使わない（G-d10。利用者の決定、2026-12-21）。S-7で、ログの行に `client_reference` が載らず、`client_reference` による絞り込みが完全一致ではないため、照会の結果がそのAttemptの送信であることを確かめられないと分かった（`OPEN-MAIL-6`）。Unknown Resultは、受理された送信に届く配送結果のWebhookだけで照合し、22時間で確立できなければ §25.1 によりConsistency Reviewへ送る。Webhookが届かないことを「送られていない」証拠にしない（`EML-RSD-002`）。

ZeptoMailのWebhookは、受信側が `404`・`503` を返すと最初の配信から +10分・+30分・+70分に再配信され、`503` を返し続けた1件では、その後約30.7時間届かなかった（`OPEN-MAIL-4`、S-5）。それより後の再配信と、他の応答・他のeventでの再配信の有無・回数は確かめていない。本書は、受信側（§28 の受信口、またはそのDB）が受け付けられなかった間のeventが後から届くことを前提にしない。届かなかった場合、Unknown ResultのAttemptは §25.1 により22時間で `BLOCKED` とConsistency Reviewへ進み、すでに `SENT` のNotificationでは §28.4 のdelivery eventの記録が欠ける。これを再送や推測で補わない。

Administratorが明示的に実行するoperation-specific HTTP mappingは `SPEC-110` の `API-ADM-REC-006` が所有する。`API-ADM-REC-006` は本書の既存Notification Domain / Processing State（`§7` / `§39`）、`§30.1` のlock order、provider authority、`§37` のerror contractをそのまま再利用し、本書はそのroute / request / response schema / Operation ID semanticsを定義しない。

### 28.4 Post-acceptance delivery event

Notificationが既に `SENT` の場合:

- Delivered: receipt履歴へdelivery timestampを保存
- Soft bounce: receipt履歴へ保存
- Hard bounce: bounce classification / allowlisted reasonを保存。抑制リストにある宛先へのrequestも受理され、event名 `hardbounce`（`event_data[].object` は `mailfailure`、`reason` は `email-suppression`）として届く（S-8）。これもHard bounceとして扱う
- Feedback loop: complaint eventを保存

Notification Domain Stateは変更しない。

**EML-WHK-003:** ZeptoMailの「自動メール抑制」は、全Environmentの全Agent（業務通知用・Neon Auth用）で無効とする（利用者の決定、2026-12-10）。本書はProvider側の自動抑制を前提にしない。Hard bounce・Feedback loopの後も、宛先をProvider側で自動にsuppressさせない。

Hard bounceのeventだけで、宛先のEmail addressが無効であると扱わない。受信側のpolicyによる拒否（送信IPのblock list等）も、ZeptoMailでは恒久的な不達（hard bounce）に分類される（2026-12-09のS-1・S-8で観測。`OPEN-MAIL-7`）。

---

# Part IX — Delivery Worker / Concurrency

## 29. Worker execution model

Email送信はBrowser request内で同期実行しない。

Railway上のscheduled worker / worker processがHono API codebaseのserver serviceを直接実行する。

Canonical logical operation:

```text
EMAIL-WORKER-001 runEmailDeliveryBatch()
```

本仕様ではpublic / internal HTTP worker endpointを追加しない。これにより`SPEC-110`の`public/self/staff/admin/webhooks` namespaceを維持する。

Deployment上のscheduler command / frequencyは `SPEC-180`、共通retry cadenceは `SPEC-150` が定義する。

---

## 30. Claim primitive

複数workerが同一Jobを同時送信しないため、`app.email_delivery_jobs` をclaimする。

Claim transaction:

1. isolation=`READ COMMITTED`
2. candidate条件:
   - Notification State IN (`PENDING`,`FAILED_RETRYABLE`)
   - Job `processing_state = 'READY'`
   - `next_attempt_at IS NULL OR next_attempt_at <= transaction_timestamp()`
3. `ORDER BY next_attempt_at NULLS FIRST, notification_requests.created_at, email_delivery_jobs.id`
4. `FOR UPDATE OF email_delivery_jobs, notification_requests SKIP LOCKED`
5. Jobを `CLAIMED`
6. `claim_token = gen_random_uuid()`
7. `claimed_by = worker instance identifier`
8. `claim_expires_at = transaction_timestamp() + interval '120 seconds'`
9. commit

外部network call前にclaim transactionを閉じる。

`UNKNOWN_RESULT` のJobはclaimしない。Unknown Resultの照合（§28.3、`SPEC-150` `REL-EML-009` のprobe）はProviderを呼ばず、受信済みのreceiptだけを見るため、leaseを要しない。probeは、Notification Stateが `PENDING` / `FAILED_RETRYABLE`、Jobが `processing_state='UNKNOWN_RESULT'` かつ `next_attempt_at <= transaction_timestamp()` の行を、§30.1 のlock orderで `FOR UPDATE SKIP LOCKED` により取得し、1つのshort transactionで、§28.3 の適用、次のprobeの `next_attempt_at` の設定、または §25.1 の22時間の期限による `BLOCKED` のいずれかを行う。Jobを `CLAIMED` にしないので、§28.3 の再検証（Jobが `UNKNOWN_RESULT`）はprobeでも成り立つ。

§25.1 の22時間の期限の処理は、probeの回数によらず行う。probeが次の予定を決めるときは、`next_attempt_at` を、`SPEC-150` `REL-EML-009` のcadenceによる次の時刻と、期限の時刻（そのAttemptの `provider_called_at` + 22時間）のうち早い方とし、cadenceのprobeを使い切った場合は期限の時刻とする。Jobを `UNKNOWN_RESULT` にするとき（§26、§31.1）の最初の `next_attempt_at` も同じ規則で決める。期限の時刻以後に実行したprobeは、§28.3 を適用できなければ、§25.1 によりJobを `BLOCKED` とし、Caseを作る。

**EML-CLM-001:** `FOR UPDATE SKIP LOCKED` を使用し、同一rowでworker同士を長時間blockさせない。

**EML-CLM-002:** Claim Leaseは120秒とし、ZeptoMail 10秒request deadlineより十分長くする。

### 30.1 Lock ordering

Email support persistenceで複数rowをlockする場合の順序は次とする。

```text
email_delivery_jobs
-> notification_requests
-> email_delivery_attempts
```

Admin retry / cancel、send result persist、lease recoveryも同順序を使用する。

---

## 31. Crash recovery

### 31.1 Crash after claim / before provider attempt

Job `CLAIMED` のleaseが期限切れし、active attemptに `provider_called_at IS NULL` なら、claimをreleaseして `READY` へ戻し、新workerが処理してよい。`provider_called_at IS NOT NULL` かつProvider Acceptance未確定なら `UNKNOWN_RESULT` へ戻し、§28.3 の照合だけを許可する（Send Mail APIを再度呼ばない。`EML-IDM-002`）。

### 31.2 Crash after provider call marker / before network call

`provider_called_at` はnetwork call直前のshort transactionで記録する。

このtransactionでは、Job行を §30.1 のlock orderで `FOR UPDATE` により取得し、Jobが `CLAIMED`、`claim_token` が自分のtoken、`claim_expires_at > transaction_timestamp()` のすべてを満たす場合だけ `provider_called_at` を記録してcommitする。1つでも満たさなければ（leaseが期限切れになり、§31.1 によりclaimが解放された・別のworkerがclaimした場合を含む）、markerを記録せず、Send Mail APIを呼ばずに処理を中止する。そのAttemptは `provider_called_at IS NULL` のまま残り、送信されていない。これにより、停止していた元のworkerが復帰しても、新しいworkerと同じNotificationを重複して送らない。

その直後にcrashした場合、実際には未送信であってもlocal側は「送信開始可能性あり」と扱う。

Send Mail APIを再度呼ばず §28.3 で照合するため、duplicate sendは発生しない。実際には送られていなかった場合は照合で確定できず、§25.1 によりConsistency Reviewへ進む（`UCR-120-001`）。

### 31.3 Crash / DB failure after Provider Acceptance

Provider success response後にDB persistできなかった場合、Attemptは`provider_called_at`あり・accept結果未保存となる。

lease expiry後:

- Job `UNKNOWN_RESULT`
- Notification `FAILED_RETRYABLE`
- §28.3 の照合（署名検証済みWebhook）

照合でProvider Acceptanceを確立できたらNotification `SENT`へ収束する。

新Attempt / 新Provider Correlation Keyを作成せず、Send Mail APIを再度呼ばない。

---

## 32. Canonical send sequence

1. Job claim
2. source suppression predicate評価
3. Recipient Snapshot確認 / 必要ならNeon Auth lookup
4. render context Zod validation
5. React Email HTML / text render
6. Delivery Attempt作成
7. request payload hash保存
8. claimの所有権と期限を確かめ、`provider_called_at` をDB commit（§31.2。所有権を失っていれば中止し、9へ進まない）
9. DB transaction外でZeptoMail Send Mail API call
10. Provider response分類
11. short DB transactionでAttempt / Notification / Job更新
12. claim release / close

### 32.1 Suppression before provider call

`KARAOKE_RESERVATION_CONFIRMED` でsource Reservationが既に `CANCELED` の場合のみ、本仕様で定義したsuperseded suppressionを適用できる。Jobの `last_failure_class` が `RESTORE_UNVERIFIED`（§25.2）のときは適用しない（§34.2）。

- Provider call未開始: Notification `CANCELED`
- Job `CLOSED`
- cancellation notificationが存在しなければ同じbusiness cause規則で補完

他Notification Typeをsource state変化だけで自動cancelしない。

---

# Part X — Retry Semantics

## 33. Retry classification

本仕様は「何をretryしてよいか」を定義する。具体的な通常backoff sequence /最大自動retry回数は `SPEC-150` がCanonical Ownerとなる。

| Failure | Auto retry | Same Delivery Attempt | New Delivery Attempt | Manual recovery |
|---|---:|---:|---:|---:|
| Auth lookup temporary failure | Yes | No provider call | 次cycleでNew attempt可 | 可 |
| Email missing / unverified | No | - | 条件修復後 | 可 |
| Auth Identity not found | No | - | 原則不可 | review |
| Render context invalid | No | - | context修復後 | review |
| Provider rate limit（未受理が明確） | Yes | No | Yes | 可 |
| Provider network timeout | 照合のみ | **照合のみ（再送しない）** | No | 照合期限（§25.1）超過でreview |
| Provider 5xx | 照合のみ | **照合のみ（再送しない）** | No | 照合期限（§25.1）超過でreview |
| `client_reference` の拒否 | No | No | No | implementation修復後のみ |
| Provider permanent recipient rejection before acceptance | No | No | recipient refresh後のみ | 可 |
| DB failure before provider call | Yes | no provider side effect | 状況に応じ | 可 |
| DB failure after provider call | 照合のみ | **照合のみ（再送しない）** | No | 照合期限（§25.1）超過でreview |
| Notification already `SENT` | No | No | No | resend禁止 |
| Notification `CANCELED` | No | No | No | retry禁止 |

**EML-RTY-001:** Notification retryは元Order / Ticket / Reservation / Goods / Refund operationを呼び直さない。

**EML-RTY-002:** `FAILED_RETRYABLE` は「常に自動retryする」を意味しない。`BLOCKED` support stateでは原因修復まで停止する。

---

# Part XI — Notification Cancellation

## 34. `CANCELED` semantics

`CANCELED` はProvider Acceptance前のNotification Requestを「この論理通知は今後送らない」と確定するDomain Stateである。

### 34.1 Cancel可能state

許可:

- `PENDING -> CANCELED`
- `FAILED_RETRYABLE -> CANCELED`

禁止:

- `SENT -> CANCELED`
- `CANCELED -> *`

### 34.2 Workerとの競合

Admin / suppression cancellationはJob / Notificationをlockし、次のときだけ成立する。

- Job `READY` または `BLOCKED`
- active `CLAIMED` でない
- `UNKNOWN_RESULT` でない
- Provider Acceptance済みAttemptがない
- result `UNKNOWN` のまま確定していないAttemptがない（§25.1 の22時間の期限、§25.2 のrestoreで `BLOCKED` になったJobを含む）
- Admin cancellationで、Jobの `last_failure_class` が `RESTORE_UNVERIFIED`（§25.2）なら、requestの `restore_unsent_confirmed = true`（Administratorが、復元点より後にそのNotificationを送っていないことを確かめたという明示）
- suppression cancellation（§32.1）では、Jobの `last_failure_class` が `RESTORE_UNVERIFIED` でない（自動の処理は送っていないことを確かめられず、明示もできないため）

`CLAIMED` / `UNKNOWN_RESULT` では `409 NOTIFICATION_IN_FLIGHT` または `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` とし、cancelを成立させない。result `UNKNOWN` のAttemptが残るJobも、`BLOCKED` であっても `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` とする。受理されていた可能性があり、`CANCELED` / `CLOSED` にすると、後から見つかったreceiptを §28.3 で照合できなくなるためである。`RESTORE_UNVERIFIED` のJobで `restore_unsent_confirmed = true` がないcancelも、同じ理由で `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` とする（復元点より後の送信の記録は復元したDBに残らず、Attemptがなくても送られていたおそれがある）。suppression cancellationは `RESTORE_UNVERIFIED` のJobを取り消さず、Jobを `BLOCKED`、Caseをunresolvedのまま残す。source Reservationが `CANCELED` でも同じとし、取り消すかはAdministratorが §25.2 の5のとおり確かめてから `API-ADM-EML-005` で決める。

**EML-CAN-001:** Providerへ受理された可能性がある通知を「cancelしたから送られていない」と偽装しない。

### 34.3 Source Business cancellationとの関係

source Order / Reservation / Refund state changeとNotification `CANCELED` を自動同一視しない。

例外は本書11章で定義した未送信Karaoke Reservation confirmationのsuperseded suppressionだけである。

Reservation cancellation自体は別の `KARAOKE_RESERVATION_CANCELED` Notification Requestを生成する。

**EML-CAN-002:** Notification cancellationから元Order / Ticket / Reservation / Goods stateを変更しない。

---

# Part XII — Administrator Server Operation

## 35. Capability mapping

新しいCapabilityを追加しない。

- Notification / delivery failure read: `recovery.review`
- failed notification retry / unsent cancel: `recovery.exception.execute`

これは `SPEC-060` の定義どおり、`recovery.exception.execute` をgeneric superuser bypassとして使用するものではない。本章の明示Operationだけに適用する。

Staff RoleにはEmail Notification管理Capabilityを与えない。

---

## 36. Admin API catalog

### `API-ADM-EML-001` — List Notification Requests

- **Method:** `GET`
- **Path:** `/api/v1/admin/notifications`
- **Auth:** Administrator
- **Capability:** `recovery.review`
- **Query allowlist:**
  - `state=PENDING|SENT|FAILED_RETRYABLE|CANCELED`
  - `notification_type=<canonical type>`
  - `processing_state=READY|CLAIMED|UNKNOWN_RESULT|BLOCKED|CLOSED`
  - `limit`, `cursor` per SPEC-110
- **Response:** `notification_ref` = `email_delivery_jobs.public_ref`, notification type, Domain state, processing state, created/sent timestamp, source public refs, last failure class
- **Do not return:** recipient Email全文、render_context全文、Internal ID、Email body全文、Provider response body

### `API-ADM-EML-002` — Notification Detail

- **Method:** `GET`
- **Path:** `/api/v1/admin/notifications/{notification_ref}`
- **Capability:** `recovery.review`
- **Lookup:** `email_delivery_jobs.public_ref` → Notification Request / source public refs
- **Response:** allowlisted operational summary、template id/version、recipient snapshot status (`PRESENT|MISSING`, address masked)、last attempt summary、provider message ID if operationally必要
- **404:** unknown ref

### `API-ADM-EML-003` — Delivery Attempts

- **Method:** `GET`
- **Path:** `/api/v1/admin/notifications/{notification_ref}/delivery-attempts`
- **Capability:** `recovery.review`
- **Response:** attempt ref, attempt no, result, failure stage/class, safe provider error code, provider message ID, timestamps
- **No response:** Email body、full provider body、raw recipient Email

### `API-ADM-EML-004` — Retry Failed Notification

- **Method:** `POST`
- **Path:** `/api/v1/admin/notifications/{notification_ref}/retry`
- **Capability:** `recovery.exception.execute`
- **Idempotency-Key:** required
- **Body:**

```json
{
  "recipient_mode": "SNAPSHOT"
}
```

Zod:

```ts
z.object({
  recipient_mode: z.enum(["SNAPSHOT", "CURRENT_VERIFIED"]).default("SNAPSHOT"),
  restore_unsent_confirmed: z.boolean().default(false)
})
```

Preconditions:

- Notification = `FAILED_RETRYABLE`
- Job != `CLAIMED`
- Job != `UNKNOWN_RESULT`
- no accepted provider attempt
- result `UNKNOWN` のまま確定していないAttemptがない（`EML-IDM-002`、§25.1。違反は `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN`）
- `CURRENT_VERIFIED` は15.3の追加条件を満たす
- Jobの `last_failure_class` が `RESTORE_UNVERIFIED`（§25.2）なら `restore_unsent_confirmed = true`（Administratorが、復元点より後にそのNotificationを送っていないことを確かめたという明示）。違反は `409 NOTIFICATION_NOT_RETRYABLE_NOW`。`RESTORE_UNVERIFIED` でないJobでは、この欄を判定に使わない（利用者の決定、2026-12-23）

Effect:

- 元Business Cause / Notification rowを維持
- 必要ならrecipient snapshot revision更新
- Job `READY`
- Jobの `last_failure_class` が `RESTORE_UNVERIFIED` なら、`NULL` に戻す
- `next_attempt_at = transaction_timestamp()`
- Provider network callはadmin request内で実行しない

Success:

- `202`
- `result = RETRY_SCHEDULED`

`SENT` は `409 NOTIFICATION_ALREADY_SENT`、`CANCELED` は `409 NOTIFICATION_CANCELED`。

### `API-ADM-EML-005` — Cancel Unsent Notification

- **Method:** `POST`
- **Path:** `/api/v1/admin/notifications/{notification_ref}/cancel`
- **Capability:** `recovery.exception.execute`
- **Idempotency-Key:** required
- **Body:**

```json
{
  "reason": "NO_LONGER_REQUIRED"
}
```

`reason` はallowlisted operational reason codeとし、free textを必須にしない。

`restore_unsent_confirmed`（boolean、既定 `false`）は、Jobの `last_failure_class` が `RESTORE_UNVERIFIED` のときだけ判定に使い、§34.2 の条件とする（`API-ADM-EML-004` と同じ意味）。cancelが成立しても `RESTORE_UNVERIFIED` は変えない（復元後に取り消したことが分かるように残す）。

Preconditionsは34章に従う。

Success:

- `200`
- Notification `CANCELED`
- Job `CLOSED`
- Business source unchanged

### 36.1 Admin transport idempotency

Admin retry / cancelは `SPEC-110` のTransport Idempotency semanticsを使用する。

- same Principal + Operation ID + normalized fingerprintで同じresultを再利用
- same key / different payloadは `409 IDEMPOTENCY_KEY_REUSED`
- Transport keyが失われてもDomain state / row lockでduplicate effectを防ぐ

### 36.2 Unknown Result reconciliation boundary (SPEC-110-owned)

Unknown Result reconciliationのAdministrator向けoperation-specific HTTP mappingは `SPEC-110` の `API-ADM-REC-006` がCanonical Ownerとして定義する。本書は次を提供する側であり、`API-ADM-REC-006` はそれらを変更せず再利用する。

- 既存Notification Domain State / Processing State（`§7` / `§39`、`UNKNOWN_RESULT` / `BLOCKED` / `SENT` / `CLOSED`）
- `§30.1` のcanonical local lock order
- Provider Correlation Keyによるprovider authority（§28.3）
- `§37` のNotification error code contract

**EML-REC-001:** `API-ADM-REC-006` を理由に新しいNotification State、Capability、retry、Provider Correlation Key、recipient変更を本書へ追加してはならない。blind resend / 新Provider Correlation Key禁止の既存境界を維持する。route / request / response schema / Operation ID semanticsは `SPEC-110` が所有し、本書は重複定義しない。

---

## 37. Notification API error codes

SPEC-110 common error envelopeを使用し、追加codeは本仕様のNotification operationだけに限定する。

| HTTP | Code | 意味 | retryable |
|---:|---|---|---|
| 409 | `NOTIFICATION_ALREADY_SENT` | `SENT` でretry/cancel不可 | false |
| 409 | `NOTIFICATION_CANCELED` | `CANCELED` でretry不可 | false |
| 409 | `NOTIFICATION_IN_FLIGHT` | worker claim中 | true |
| 409 | `NOTIFICATION_PROVIDER_RESULT_UNKNOWN` | provider acceptance不明でblind mutation不可 | false |
| 409 | `NOTIFICATION_NOT_RETRYABLE_NOW` | repair precondition未成立 | false |
| 422 | `NOTIFICATION_RECIPIENT_UNAVAILABLE` | current verified recipientを安全に取得不能 | false |
| 503 | `EMAIL_PROVIDER_TEMPORARY_FAILURE` | ZeptoMail依存一時障害 | true |

Internal provider response body、stack trace、SQLSTATE、Email全文を`details`へ含めない。

---

# Part XIII — Email Delivery Support Persistence

## 38. Canonical ownership

`SPEC-100` が所有する `app.notification_requests` は変更しない。

本書はEmail delivery processingのため次のsupport tableを追加する。

```text
app.email_delivery_jobs
app.email_delivery_attempts
app.email_provider_webhook_receipts
```

これらのProcessing StateはNotification Domain Stateではない。

---

## 39. `app.email_delivery_jobs`

Purpose: 1 Notification Requestに1件対応し、Template pin、recipient snapshot、claim lease、queue stateを保持する。

| Column | Type | Null | Rule |
|---|---|---:|---|
| `id` | bigint identity | No | PK |
| `public_ref` | uuid | No | `gen_random_uuid()`, UNIQUE |
| `notification_request_id` | bigint | No | FK -> `notification_requests(id)` ON DELETE RESTRICT, UNIQUE |
| `provider` | text | No | `ZEPTOMAIL` only |
| `template_id` | text | No | canonical template ID |
| `template_version` | integer | No | `> 0` |
| `recipient_email_snapshot` | text | Yes | first send前にserver-side設定 |
| `recipient_snapshot_revision` | integer | No | default 0, `>= 0` |
| `recipient_snapshot_at` | timestamptz | Yes | snapshot時刻 |
| `processing_state` | text | No | support state |
| `next_attempt_at` | timestamptz | Yes | queue schedule |
| `claim_token` | uuid | Yes | claimed時のみ |
| `claimed_by` | text | Yes | non-secret worker instance ID |
| `claim_expires_at` | timestamptz | Yes | claimed時のみ |
| `last_failure_class` | text | Yes | allowlisted classification |
| `last_error_code` | text | Yes | safe provider/internal code only |
| `created_at` | timestamptz | No | `transaction_timestamp()` |
| `updated_at` | timestamptz | No | repository update |

Processing State:

```text
READY
CLAIMED
UNKNOWN_RESULT
BLOCKED
CLOSED
```

CHECK:

- `CLAIMED` -> `claim_token`, `claimed_by`, `claim_expires_at` all non-null
- non-`CLAIMED` -> claim fields null
- `BLOCKED` / `CLOSED` -> `next_attempt_at IS NULL`
- `recipient_email_snapshot IS NULL` iff `recipient_snapshot_at IS NULL`

Named constraints / indexes:

- `pk_email_delivery_jobs`
- `uq_email_delivery_jobs_public_ref`
- `uq_email_delivery_jobs_notification_request`
- `ck_email_delivery_jobs_provider`
- `ck_email_delivery_jobs_processing_state`
- `ck_email_delivery_jobs_claim_shape`
- `ix_email_delivery_jobs_queue(processing_state, next_attempt_at, id) WHERE processing_state IN ('READY','UNKNOWN_RESULT')`
- `ix_email_delivery_jobs_claim_expiry(claim_expires_at) WHERE processing_state='CLAIMED'`

Normal hard delete禁止。

---

## 40. `app.email_delivery_attempts`

Purpose: recipient / render / provider requestのattempt historyとProvider Correlation Keyを保持する。

| Column | Type | Null | Rule |
|---|---|---:|---|
| `id` | bigint identity | No | PK |
| `public_ref` | uuid | No | UNIQUE |
| `email_delivery_job_id` | bigint | No | FK -> jobs(id) ON DELETE RESTRICT |
| `attempt_no` | integer | No | `> 0` |
| `result` | text | No | support result |
| `failure_stage` | text | Yes | recipient/render/provider/persistence |
| `failure_class` | text | Yes | allowlisted classification |
| `recipient_email_snapshot` | text | Yes | attempt時の宛先snapshot |
| `recipient_snapshot_revision` | integer | No | job revision copy |
| `provider_correlation_key` | text | No | UNIQUE。§25 のProvider Correlation Key |
| `payload_sha256` | text | Yes | rendered request fingerprint |
| `provider_message_id` | text | Yes | ZeptoMail `request_id`（§24.4、§28.3）, partial UNIQUE |
| `provider_http_status` | integer | Yes | safe numeric status |
| `provider_error_code` | text | Yes | allowlisted code only |
| `started_at` | timestamptz | No | server time |
| `provider_called_at` | timestamptz | Yes | provider call可能性marker |
| `provider_accepted_at` | timestamptz | Yes | acceptance confirmation |
| `finished_at` | timestamptz | Yes | definitive local result |
| `created_at` | timestamptz | No | server time |
| `updated_at` | timestamptz | No | server time |

Result:

```text
PREPARED
ACCEPTED
RETRYABLE_FAILURE
PERMANENT_FAILURE
UNKNOWN
```

Failure Stage:

```text
RECIPIENT_RESOLUTION
RENDER
PROVIDER_REQUEST
PROVIDER_RESPONSE
PERSISTENCE
```

Constraints / indexes:

- `uq_email_delivery_attempts_job_no(email_delivery_job_id, attempt_no)`
- `uq_email_delivery_attempts_provider_correlation_key(provider_correlation_key)`
- partial unique `ux_email_delivery_attempts_provider_message_id(provider_message_id) WHERE provider_message_id IS NOT NULL`
- `ix_email_delivery_attempts_job_started(email_delivery_job_id, started_at DESC)`
- `ix_email_delivery_attempts_unknown(provider_called_at) WHERE result='UNKNOWN'`

Email HTML / plain text全文、Provider response body全文を保存しない。

---

## 41. `app.email_provider_webhook_receipts`

Purpose: ZeptoMail Webhookの署名検証済みeventをdedupeし、delivery historyを追跡する。

Columns:

- `id bigint identity PK`
- `provider text NOT NULL CHECK (provider='ZEPTOMAIL')`
- `provider_event_key text NOT NULL` — verified `webhook_request_id`
- `event_index integer NOT NULL CHECK (event_index >= 0)` — `event_message` の中の位置（§28.1）
- `email_delivery_attempt_id bigint NULL FK -> email_delivery_attempts(id) ON DELETE RESTRICT`
- `provider_message_id text NULL` — 要素の `request_id`（§28.2）
- `provider_correlation_key text NULL` — 要素の `client_reference`。§25 の形式に完全に合う場合だけ保存する（§28.2）
- `event_type text NOT NULL`
- `event_occurred_at timestamptz NOT NULL`
- `processing_result text NOT NULL CHECK IN ('PROCESSED','IGNORED','UNMATCHED')` — `UNMATCHED` は未適用（Attemptに一致しない、またはprovider callの途中のAttemptに一致した。§28.2）
- `delivery_detail_code text NULL`
- `payload_sha256 text NOT NULL`
- `received_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `processed_at timestamptz NULL`

Indexes:

- `uq_email_provider_webhook_receipts_event_key(provider_event_key, event_index)`
- `ix_email_provider_webhook_receipts_message_time(provider_message_id, event_occurred_at DESC)`
- `ix_email_provider_webhook_receipts_unmatched(received_at) WHERE processing_result='UNMATCHED'`
- `ix_email_provider_webhook_receipts_unmatched_key(provider_correlation_key) WHERE processing_result='UNMATCHED'`

raw webhook bodyは署名検証中だけmemoryで扱い、通常DBへ全文保存しない。

---

## 42. Migration / transaction rules

SPEC-120 support table migrationは`SPEC-100`のarchitectureに従う。

- schema=`app`
- Internal PK=`bigint GENERATED ALWAYS AS IDENTITY`
- Admin APIでaddressableなJob / AttemptはUUID `public_ref`
- state/result=`text + named CHECK`
- timestamp=`timestamptz`
- historical FK=`ON DELETE RESTRICT`
- normal hard delete禁止
- isolation=`READ COMMITTED`
- explicit row lock
- `40001`, `40P01`, `55P03`（lock timeout）だけをstandard transaction retryable SQLSTATEとして扱う
- known unique/constraint loserだけを既存結果へ収束
- ZeptoMail / Neon Auth network call中にDB transactionをopenしない

**EML-DB-001:** `app.notification_requests.state`へProcessing Stateを追加してはならない。

**EML-DB-002:** provider response JSONを`render_context`へ保存しない。

**EML-DB-003:** Recipient Emailは`render_context`ではなくEmail delivery support persistenceへ保存する。

---

# Part XIV — Failure Semantics

## 43. Failure matrix

| Failure | Notification | Job / Attempt | Source Business | Recovery |
|---|---|---|---|---|
| Notification Request generation DB failure before commit | commit成否に従う | 未生成 | upstream DB failure semantics | source state確認後retry |
| committed sourceにNotification Request欠落 | missing | missing | **変更なし** | deterministic causeで通知だけ補完 |
| recipient Auth lookup temporary | `FAILED_RETRYABLE` | `READY` | 変更なし | auto retry |
| recipient missing/unverified | `FAILED_RETRYABLE` | `BLOCKED` | 変更なし | Email確認後manual/current recovery |
| Auth Identity missing | `FAILED_RETRYABLE` | `BLOCKED` | 変更なし | review |
| render failure | `FAILED_RETRYABLE` | `BLOCKED` | 変更なし | context / implementation repair |
| provider temporary 429 | `FAILED_RETRYABLE` | `READY` | 変更なし | backoff |
| provider permanent rejection before acceptance | `FAILED_RETRYABLE` | `BLOCKED` | 変更なし | recipient/config repair |
| provider response unknown | `FAILED_RETRYABLE` | `UNKNOWN_RESULT` | 変更なし | §28.3の照合（再送しない） |
| DB failure before provider call | state維持またはfailed tracking | lease recovery | 変更なし | retry |
| DB failure after provider acceptance | `FAILED_RETRYABLE` until reconciled | `UNKNOWN_RESULT` | 変更なし | webhook |
| duplicate worker | 1 worker only | `SKIP LOCKED` loser skips | 変更なし | none |
| already `SENT` | `SENT` | `CLOSED` | 変更なし | resend禁止 |
| `CANCELED` | `CANCELED` | `CLOSED` | 変更なし | resend禁止 |
| business source inconsistency | state保持 / failed | `BLOCKED` | 変更なし | Consistency Review |

### 43.1 Consistency Review required cases

少なくとも次をConsistency Review対象とする。

- same `business_cause_key` でtype / recipient / source / context不一致
- Unknown Provider Resultが照合期限（§25.1）を超過
- webhook correlationが複数Attemptへ解決
- recipient profile / auth subject relation破損
- render contextとsource entityが論理矛盾
- Notification `CANCELED` なのにProvider Acceptance証拠を後から受信

既存 `app.consistency_review_cases` はNotification Request FKを持たないため、`source_order_id` または`source_reservation_id`を対象FKとして使用し、reason codeにEmail consistency reasonを保存する。Notification Internal IDを`details`へ露出目的で入れず、server-side correlationはJob public ref / source relationで行う。

---

# Part XV — Security / Privacy Boundary

## 44. Secret

Server-only:

- ZeptoMail Send Mail token
- ZeptoMail Webhook Authentication Key（current / previous）
- 限定Auth Directory参照を含むworker専用DB credential
- Provider correlation internals that need not be Client visible

Clientへ返さない。

---

## 45. Personal data

Recipient EmailはPIIである。

- `app.email_delivery_jobs.recipient_email_snapshot` に必要最小限保存する。
- delivery attemptへそのattempt時snapshotを履歴としてコピーする。
- Admin APIはdefaultでmasked表示する。
- application logへfull recipient Emailを通常出力しない。
- metric labelへEmailを使用しない。
- Error responseへEmailを含めない。
- Provider webhook raw bodyを通常永続化しない。

normal hard deleteは禁止し、将来のprivacy retention / anonymization policyは `SPEC-140` / `SPEC-160` が本support persistenceを対象に明示する。

---

## 46. Email content data minimization

Templateへ含めてよい情報:

- event name
- Public Reference
- purchase / reservation / refund summary
- userが購入した商品名・数量
- reservation usage time
- server-side configured handoff guidance
- Mypage CTA

含めてはならない情報:

- Password / reset token / verification token
- Neon access / refresh token
- Stripe secret / payment method secret
- raw QR token
- card data
- Internal bigint ID
- server stack / SQLSTATE
- arbitrary provider response body

---

## 47. Transactional Email / unsubscribe

本仕様の6 Notification Typeは購入・予約・取消・返金に直接関係する**Transactional Email**であり、Marketing subscriptionとは分離する。

- Marketing consentを送信Preconditionにしない。
- 通常のunsubscribe linkを本文へ追加しない。
- Marketing contentを同じTemplateへ混在させない。
- 将来Marketing Emailを追加する場合は、本Business Notification Typeへ便乗せず別Requirement / consent / unsubscribe contractを定義する。

外部法令・Provider policyによりTransactional Emailにも追加header等が必須となる場合は、`SPEC-140` / Provider contract更新で適用する。

---

# Part XVI — Implementation Boundary

## 48. 推奨source organization

```text
src/email/
  notification-types.ts
  generation.ts
  recipient-resolver.ts
  renderer.ts
  provider/
    zeptomail.ts
  worker.ts
  retry-classifier.ts
  webhook.ts
  templates/
    entry-purchase-confirmation-v1.tsx
    karaoke-reservation-confirmation-v1.tsx
    goods-purchase-confirmation-v1.tsx
    entry-goods-purchase-confirmation-v1.tsx
    karaoke-reservation-cancellation-v1.tsx
    order-refund-succeeded-v1.tsx
  schemas/
    contexts.ts
    provider.ts
src/api/routes/
  admin-notifications.ts
src/api/webhooks/
  zeptomail.ts
```

Business Confirmation serviceはEmail senderを直接callせず、Notification Request generation serviceだけを呼ぶ。

---

## 49. Zod schema boundary

最低限次をZodでruntime validateする。

- notification type discriminated union
- render context per template
- provider webhook event envelope after signature verification
- Admin list query
- Admin retry body
- Admin cancel body
- Notification / Attempt success response

`render_context`はJSONBだからといってunknown objectのままTemplateへ渡さない。

---

# Part XVII — Idempotency Matrix

## 50. Idempotency categories

| Layer | Key / primitive | Meaning |
|---|---|---|
| Domain notification | `business_cause_key UNIQUE` | 同一Business Eventから同一論理Notification Request最大1件 |
| Delivery job | `UNIQUE(notification_request_id)` | 1 Notification Requestに1 Email Job |
| Delivery attempt | `UNIQUE(job_id, attempt_no)` | attempt history重複防止 |
| Provider correlation | `r39x-email/<job_ref>/<attempt_no>` | Attemptと送信記録・Webhookの相関。重複送信は1 Attempt 1回のprovider call（`EML-IDM-002`）で防ぐ |
| Provider message | partial UNIQUE `provider_message_id` | 1 provider emailを複数Attemptへbindしない |
| Webhook | UNIQUE verified `webhook_request_id` + `event_index`（§28.1） | Provider event replay重複処理防止 |
| Admin transport | `Idempotency-Key` + Principal + Operation + fingerprint | HTTP retryのduplicate mutation防止 |

**EML-IDM-003:** Client Request IDまたはAdmin Transport keyをDomain Business Causeの唯一keyにしない。

**EML-IDM-004:** Provider Correlation KeyをNotification `business_cause_key`の代替にしない。

---

# Part XVIII — Traceability

## 51. System Invariant trace

| Invariant | SPEC-120 |
|---|---|
| `INV-010-01` | Email failure / recipient failureでOrder historyを消さない |
| `INV-010-02` | Notification retryからOrder confirmationを呼ばない |
| `INV-010-03` | Notification retryからTicket issuanceを呼ばない |
| `INV-010-04` | Notification retryからKaraoke Slot / Reservationを再確定しない |
| `INV-010-06` | 全failure matrixでBusiness TransactionをRollbackしない |
| `INV-010-07` | Email Provider callをBusiness Confirmation atomicityへ混入しない |
| `INV-010-08` | Email CTAはowner-safe Mypage route、Admin operationはserver-side capability |
| `INV-010-10` | business cause / claim / provider correlation / webhook dedupe |

---

## 52. Functional Requirement trace

| Requirement | 主な仕様 |
|---|---|
| `FR-EML-001` | Part I Auth Notification分離 |
| `FR-EML-002` | `ENTRY_PURCHASE_CONFIRMED` / `ENTRY_GOODS_PURCHASE_CONFIRMED` |
| `FR-EML-003` | `KARAOKE_RESERVATION_CONFIRMED` |
| `FR-EML-004` | `GOODS_PURCHASE_CONFIRMED` / `ENTRY_GOODS_PURCHASE_CONFIRMED` |
| `FR-EML-005` | Cancellation / Refund通知を必要最小限追加 |
| `FR-EML-006` | Notification Request generation / worker分離 |
| `FR-EML-007` | Failure matrix / `DI-030-008` |
| `FR-EML-008` | Notification-only retry |
| `FR-EML-009` | Business Cause / Provider correlation / Transport idempotency分離 |
| `FR-EML-010` | `FAILED_RETRYABLE`, support state, provider recovery |
| `FR-EML-011` | CTA / Mypage route、Email非Authority |
| `FR-EML-012` | Template全文 / Provider / retry classification |
| `FR-ADM-001,019〜022` | Admin notification recovery operation / authorization / audit-ready result |
| `FR-XFN-019〜021,024,033` | external failure分離、追跡可能性、secret境界 |

---

## 53. Domain / Page / Auth trace

### Domain

- `BR-NTF-001〜006`
- `DI-030-008 Notification Independence`
- `DI-030-012 Retry-safe Domain Effects`
- related `BR-ORD-*`, `BR-TKT-*`, `BR-KRK-*`, `BR-GDS-*`

### Page / Flow

- `PG-XFN-001` Purchase Status
- `PG-MYP-004` Order Detail
- `PG-MYP-006〜007` Entry Ticket / QR
- `PG-MYP-009〜010` Karaoke Reservation / QR
- `PG-MYP-011〜012` Goods purchase
- related `UF-TKT-*`, `UF-KRK-*`, `UF-GDS-*`, `UF-MYP-*`, `UF-XFN-*`

Email未達時もこれらPageのBusiness Database current stateが利用者向けAuthorityである。

### Authentication

- `AR-SES-*`: server-side Auth verification
- `AR-ID-*`: Auth Subject ↔ Business Profile
- `AR-AZ-*`: high privilege operation authorization
- `AR-ROLE-013〜014`: explicit capability / recovery exception boundary
- `AR-FAIL-*`: Auth service failure時のFail Closed

---

## 54. Payment / Karaoke / Database / API trace

### Payment

- `PAY-CFM-*`: purchase confirmation後のNotification generation
- `PAY-RFD-*`: full Refund `SUCCEEDED` notification
- `PAY-IDM-*`: source Business idempotency
- `PAY-REC-*`: EmailはPayment consistencyを上書きしない

### Karaoke

- `KRK-CFM-*`: Reservation confirmation
- `KRK-CAN-*`: cancellation notification trigger
- Reservation cancellation後もSlot / Ticket ruleはSPEC-090 Authority

### Database

- `DB-XFN-001`
- `app.notification_requests`
- `business_cause_key UNIQUE`
- `ix_notification_requests_pending`
- SPEC-120 support tables / constraints / queue indexes
- `READ COMMITTED`
- `FOR UPDATE SKIP LOCKED`

### API

- `API-IDM-001〜002`
- `API-WHK-EML-001`
- `API-ADM-EML-001〜005`
- `API-ADM-REC-006`（SPEC-110-owned Unknown Result reconciliation boundary; 本書state / lock order / provider authority / error contractを再利用）
- SPEC-110 Part XX §62 Notification Request generation boundary
- common request correlation ID / error envelope / Internal ID非公開

---

# Part XIX — Acceptance Criteria

## 55. Acceptance criteria

実装は少なくとも次を満たさなければならない。

1. Notification Request Domain Stateは4状態だけである。
2. Email successをOrder / Ticket / Reservation / Goods / RefundのBusiness Confirmation条件にしない。
3. ZeptoMail失敗で確定済みBusiness TransactionをRollbackしない。
4. Notification retryで元Business operationを再実行しない。
5. `business_cause_key UNIQUE`でsame logical notificationを最大1件にする。
6. `email_delivery_jobs.notification_request_id UNIQUE`でJobを1件にする。
7. Worker claimに`FOR UPDATE SKIP LOCKED`と120秒leaseを使用する。
8. ZeptoMail network call中にDB transactionをopenしない。
9. Provider call前に`provider_called_at`とProvider Correlation Keyを永続化する。
10. timeout / 5xx / response lossをUnknown Resultとし、Send Mail APIを再度呼ばず §28.3 で照合する。
11. Unknown Resultで新Attempt / 新Provider Correlation Keyを作らず、再送しない。
12. 照合期限（22時間）超過後にblind resendせず、Consistency Reviewへ送る。
13. ZeptoMail success後DB commit failureをUnknown Resultとして照合で回復できる。
14. verified webhookからProvider Acceptanceを再照合できる。
15. webhook raw body signature verificationを行う。
16. webhook duplicateをverified `webhook_request_id` uniqueでdedupeする。
17. `SENT`後のbounce等でNotification Domain Stateを逆行させない。
18. RecipientはBusiness Profile → Auth Subject → Neon Authからserver-side解決する。
19. Client supplied Email / Stripe emailをrecipient authorityにしない。
20. 初回send前にrecipient snapshotを固定し、自動retryで宛先を暗黙変更しない。
21. Unknown Result中にrecipient snapshotを変更しない。
22. render contextをZod validationし、欠落値を架空補完しない。
23. Template versionをJob作成時にpinする。
24. Template本文にQR raw token、Credential token、Stripe secretを含めない。
25. Email CTAはSPEC-050既存Mypage routeを使用する。
26. Internal bigint IDをEmail link / Admin APIへ露出しない。
27. Email body全文 / Provider response body全文を通常log / DB attempt rowへ残さない。
28. Admin readは`recovery.review`、retry/cancelは`recovery.exception.execute`を使用し、新Capabilityを追加しない。
29. Admin retryは`FAILED_RETRYABLE`だけを対象とし、`SENT`を再送しない。
30. Notification cancelはProvider Acceptance前だけであり、source Business stateを変更しない。
31. Email未達でもCustomerがMypageから確定済み権利を確認できる。
32. Provider / DB failureを送信成功として偽装しない。
33. Requirement / Rule / Page / Auth / Payment / Karaoke / Database / APIへTrace可能である。
34. Unknown Result reconciliationのAdmin HTTP mappingは `SPEC-110 API-ADM-REC-006` だけであり、本書の既存Notification State、`§30.1` lock order、provider authority、`§37` error contractを変更せず再利用する。新Provider Correlation Key / blind resend / 新Capabilityを追加しない。

---

# Part XX — External Provider Contract Note

## 56. ZeptoMail contract assumption

SPEC-120 v3.0.0は、ZeptoMail（Zoho CPaaS名義の資料を含む）の公開資料（2026-11-17閲覧）から、次を前提とする。

- Send Mail API（`POST /v1.1/email`）はAgent単位のtokenで認証し、成功時に `request_id` を返す。message IDは返さない
- 送信requestに任意の `client_reference` を付けられ、Webhookのpayloadに含まれる
- Email APIにIdempotency Key等の重複送信抑止の記載がない
- Email Logs API（`GET /v1.1/email`）は `client_reference` / `request_id` を検索条件に持ち、送信用tokenとは別のOAuth 2.0 credentialで認証する。ログは既定で60日保持される（本書は照合に使わない。§28.3、`OPEN-MAIL-6`）
- WebhookはAgent単位で設定し、`producer-signature` header（HMAC-SHA256、keyは利用者がAgentに設定するAuthentication Key）で署名される。Authentication KeyはAgentに1つである
- Webhook eventはDelivered / Soft bounce / Hard bounce / Feedback loop / Open / Clickである

これらは本システム所有者が自由に変更できる事実ではない。

次は実機で確認するまで未確定であり、本書の該当箇所は安全側の規則（確定するまで使わない、`UNKNOWN` として扱う）で書いている。確認の手段は技術確認（spike）S-1〜S-9、および運営の作業である。

| ID | 未確定の事項 | 確認 | 影響する箇所 |
|---|---|---|---|
| `OPEN-MAIL-1` | **確認済み（2026-12-09、S-1）。** JPのData CenterのAPI host、`Authorization` headerの形式、最小の送信、成功・errorの応答の形。結果は §24.1、§24.2、§24.4、§26 に反映した | S-1 | §24.1、§24.2、§24.4、§26、`SPEC-180` §31 |
| `OPEN-MAIL-2` | **確認済み（S-3。2026-12-21に記録）。** `client_reference` の最大長・使える文字（§25のkeyで送れるか）。`r39x-email/<uuid>/1_a.b:c-d`（57文字。`/ - _ . :` を含む）は `201` で受理され、Webhookに同じ値のまま載った。256文字・257文字は受理され、Webhookにもその長さのまま載った。512文字・1,000文字は `413`（`TM_8001`、`details[].code` = `SM_129`、`target` = `client_reference`）で拒否された。上限は257〜511文字の間で、それ以上は狭めていない（受理のたびに1通届くため）。§25のkeyは60文字に満たないので収まる | S-3 | §25、§26 |
| `OPEN-MAIL-3` | 重複送信の抑止の有無、5xx・timeoutの実際、error codeと再試行可否の対応、rate limitの応答と値。**確認済み（S-4。2026-12-21に記録）:** 重複送信の抑止はない。同じ `client_reference`・同じ内容で2回送ると、2回とも `201`、`request_id` は別々で、2通届いた。同じ `client_reference` で内容を変えても、`client_reference` だけを変えても同じだった。接続を確立した後40 msでclient側が打ち切ったrequestは受理・配送され、Deliveredのwebhookの `client_reference` と `request_id` で照合できた（§26）。新しい接続の確立中（50・200・500 ms）に打ち切った3回は届かなかった。不正なtokenは再び `401` `TM_4001`。応答時間は56〜1,322 ms（接続を作る最初のrequestが長い）。spikeの全送信で5xxとProvider側のtimeoutは0回。**S-9（2026-12-21に記録）:** 送信APIの応答26件のheaderに、rate limit・残量・`Retry-After` に当たるものはなかった。`429` は0回（負荷はかけていない）。公開資料には、rate limit、宛先数・大きさの上限、`client_reference` の長さ、error codeの一覧の記載がなく、statusは `201` と `400`（`TM_3004` Invalid request）だけが載っている。spikeで観測したerror codeは `401` `TM_4001` と `413` `TM_8001`（§26）だけで、5xxとProvider側のtimeoutは0回。Agentには送信回数の「ブロックの上限」と「警告の上限」の設定があり、いずれも未設定である。creditの消費はおおむね受理1通につき1通で、hard bounceになった送信も大半は数えられている（spikeの受理は25通、画面の消費は24通。差の1通の理由は未確認）。抑制（`mailfailure`）になった送信を数えるか、拒否（`401`・`413`）を数えないかは未確認である。**未確認（資料なし・誘発せず）:** rate limit応答（`429` 等）の形と値、5xxの実際、`TM_4001`・`TM_3201`・`TM_8001` 以外のerror codeと §26 の表の行の対応 | S-4、S-9 | §26、`SPEC-150` §39 |
| `OPEN-MAIL-4` | Webhookのevent名とpayload（特にDelivered）、Webhookの `request_id` がSend Mail応答と同じ値か、`webhook_request_id` が再配信で同じか、`mailagent_key` の値と性質、再配信の有無と間隔（M-2）。**暫定（2026-12-12、S-0。画面からのテスト配信のsample）:** bodyは `{event_name: [...], event_message: [{email_info: {client_reference, request_id ...}, event_data: [...], request_id}], mailagent_key, webhook_request_id}` の形で、`event_name` と `event_message` は配列（1 requestに複数のeventを載せうる）。event名は小文字（`delivered` 等）。Content-Typeは `application/json; charset=UTF-8`。2026-12-13のテスト配信2件では、1 requestのeventは1つだった（`event_name`・`event_message` とも1要素。複数を載せる場合があるかは未確認のため、配列として扱う）。送信元は1回の観測でCloudflareのnetwork（1つのIPv4 address）であり、範囲の公開資料はない。送信元が少数のaddressに集まる場合、`SPEC-140` §68 のsource IPごとのruleに当たりうる。2026-12-12に受信側のURLの誤りで `404` を返した実際の送信のDeliveredは、下記S-5と同じ間隔で再配信された。**確認済み（2026-12-13、S-0。実際の送信1通のDelivered）:** `email_info.client_reference` は送信時のProvider Correlation Key（§25）と完全に一致し、`event_message[].request_id` はSend Mail応答の `request_id` と完全に一致した（§28.2 の2）。`webhook_request_id` はこれらとは別の値である。event名は `delivered`、`event_data[0].object` は `email_delivery`、`details` は `recipient` と `status`（`DELIVERED`）を持つ。1 requestのeventは1つで、bodyは約1 KB、送信から受信まで約21秒。`email_info` には、テスト配信のsampleにあった `cc`・`bcc`・`reply_to`・`tag` のkeyがなく、Send Mail APIを呼んだ側のIP addressとみられる `remote_ip` があった。送信元はテスト配信と同じ1つのaddressだった。**確認済み（2026-12-20、S-5。Hard bounceのeventで受信側が `503` を返した）:** `404`・`503` を返すと再配信された（他の2xx・4xx・5xx、応答の遅れでの挙動は確かめていない）。間隔は最初の配信から +10分、+30分、+70分（10・20・40分と倍に増える）で、この観測では4回目に `200` を返したため、5回目以降は分からなかった（下記の2026-12-22の確認を参照）。`200` を返した後の再配信はなかった。別の観測で `503` を4回返した後も、画面のWebhookは有効のままだった（2026-12-21、利用者が確認。1件の配信の失敗では自動で無効にならない）。4回とも `webhook_request_id`、raw body、`producer-signature` の値（`ts` を含む）はbyte単位で同じであり、**`ts` は最初の配信の時刻のままで、再配信では署名を作り直さない**。そのため受信時刻との差は 約1秒、602秒、1,802秒、4,204秒となり、当初の300秒の許容では2回目以降の正しい再配信を拒否するため、§28 の手順2と `SPEC-140` `SEC-EML-013` の許容を過去24時間・未来300秒にした（G-d9。利用者の決定、2026-12-21）。**確認済み（2026-12-22、S-5。受信側が `503` を返し続けた `delivered` の1件）:** 再配信は3回（最初の配信から +10分・+30分・+70分）で、計4回届いた。4回目の後、最初の到着から約30.7時間まで何も届かなかった（間隔が倍に延び続けるなら +150分・+310分・+630分・+1,270分にも届くはずだが、届かなかった）。4回の失敗の後も、画面のWebhookは有効のままだった。約30.7時間より後に再配信が届くかは確かめていないため、本書は受信側が止まった間のeventが後から届くことを前提にしない（§28.3）。**未確認:** Soft bounce / Feedback loopの実際の送信でのpayload（event名はテスト配信のsampleで `softbounce`・`fbl_compliant`。S-6）、1 requestに複数のeventが載るか、載る場合の `event_name` と `event_message` の要素の対応（確かめるまで、§28.1 は2つ以上の要素を持つrequestを適用しない）、`mailagent_key` の性質、`delivered` 以外のevent・`404`・`503` 以外の応答（他の2xxを含む）・応答の遅れで再配信されるか、回数が違うか、約30.7時間より後に再配信が届くか | S-5 | §24.1、§27、§28.1、§28.2 |
| `OPEN-MAIL-5` | 署名入力の範囲、bodyのContent-Type、Authentication Keyの文字列からkeyのbyte列への変換、Authentication Keyを変えた直後に届く配信の署名（M-6）。公開資料では、Webhookの認証は (a) Webhookごとに設定する任意のAuthorization header（名前と値を1組）と、(b) Agentに1つだけ設定するAuthentication Keyの2種類で、併用できる。§28は (b) の署名検証を前提とし、(a) は使わない。**確認済み（2026-12-13、S-0。画面からのテスト配信2件）:** (b) はAgentの「Webhook」の画面で利用者が値を入れる（自動では作られない）。画面には「暗号化」とあるが、bodyは平文のJSONのままで、署名が付く。header は `producer-signature: ts=<13桁のepoch milliseconds>;s=<percent-encodeしたBase64>;s-algorithm=HmacSHA256` で、`s` は標準のBase64（`+` `/` `=` を使う形）の `+` `/` `=` を `%2B` `%2F` `%3D` にしたもので（2件とも50文字で、生の `+` `/` `=` を含まなかった）、percent-decodeしてからBase64 decodeすると32 byte。一致したのは「入力はraw bodyだけ」「keyは画面に入れた文字列のUTF-8 byte列」の組み合わせだけで、`ts` を入力に含めたもの、keyをBase64としてdecodeしたものは一致せず、bodyを1 byte変えると一致しなかった。`ts` は受信時刻の78〜302 ms前だった。(b) を設定すると `x-mac-algo` と `x-trans-secret` のheaderも付く（値は記録していない。§28）。最初のテスト配信に署名がなかったのは、(b) を保存する前だったためとみられる。bodyのContent-Typeは `OPEN-MAIL-4` のとおり。**確認済み（2026-12-13、S-0。実際の送信1通のDelivered）:** 署名はテスト配信と同じ組み合わせで一致し、bodyを改ざんすると一致しなかった。`ts` は受信時刻の約2.3秒前だった。実際の送信では `x-mac-algo` が `HmacSHA1` で、`x-trans-secret` は28文字のBase64（decodeすると20 byte）だった。Authentication Keyそのもの、そのBase64、SHA-256（hex・Base64）のどれとも一致しなかった。`subscription-key` のheaderも付いた（値は記録していない）。**確認済み（2026-12-20、S-6）:** Authentication Keyを変えてから1分以内の画面からのテスト配信4件（`softbounce`、`fbl_compliant`、`hardbounce`、`delivered`）は、new keyで署名された。変える前に `503` を返した実際の送信のDeliveredの再配信（+10分、+30分）は、old keyの署名のまま届いた。**未確認:** keyの長さ・文字種の制限、`x-trans-secret` の入力とkey（Authentication Keyでraw body、`ts`+body、`ts`、`mailagent_key` をHMAC-SHA1した値のいずれとも一致しなかった。§28で使わないため、これ以上は調べない）、`subscription-key` の性質（33文字の英小文字・数字・`.` で、Authentication Keyとも `mailagent_key` とも一致しなかった）。再配信の条件・間隔・回数と送信元のIPの範囲は、公開資料に記載がない | S-0、S-5、S-6 | §28、`SPEC-140` §64、`SPEC-180` §29 |
| `OPEN-MAIL-6` | Email Logs APIの認証（OAuthの取得方法とscope）、`client_reference` での一致条件、送信から記録が現れるまでの遅延、`status` の値の意味。**決定（G-d10。利用者の決定、2026-12-21）:** 下記のS-7の結果から、本書はEmail Logs APIを照合に使わない（§28.3）。**確認済み（S-7。2026-12-21に記録）:** 認証はZoho OAuthのSelf Client（JPのData Centerのaccounts server）でgrant codeからaccess token（有効期間3,600秒）とrefresh tokenを得て、`Authorization: Zoho-oauthtoken <token>`、scope `Zeptomail.email.READ` で `GET /v1.1/email` を呼ぶ。Send Mail token（`Zoho-enczapikey`）では読めない。応答は50〜100 ms。応答は `{data: {logs: [...]}, metadata: {offset, count}, status}` の形で、各行は `request_id`、`email_info`（`email_reference`・`mail_type`・`subject`・`from`・`to[]`・`processed_time`・`mailagent_key`・`status` ほか）、`email_delivery_details`、`email_tracking_details` を持つ。**行に `client_reference` は載らない。** `client_reference` による絞り込みは完全一致ではなく、keyの先頭30文字だけ、大文字にした値、末尾の語を変えた値（`…/1_a.b:c-d` に対する `…/1_a.b:c-1`）でも同じ行が返った。`…/1` に対する `…/2` は0件だった。同じkeyで2回送った送信（S-4）は2行返った。したがって、keyで照会した結果がそのAttemptの送信であることは、応答からは確かめられない。`request_id` で照会すると1行だけが返る。送信（`201`）からログに現れるまで約65〜74秒かかり（3通）、それまでは0件である。`email_info.status` は全行 `processed` で、15分後も変わらず、配送結果を表さない。配送結果は `email_delivery_details` に出る（配送済みは `{}`、hard bounceは `hardbounce`、抑制は `mailfailure` の配列）。配送済みを積極的に示す項目はない。`is_delivered`・`is_hb`・`is_mailfailure` の絞り込みは効く。`mail_type` はSend Mail APIが `send-mail`、SMTPが `smtp-mail`。1回の件数の上限は50（51以上は `422` `GE_115`）、offsetは効く。日付の絞り込みは `date_from`・`date_to`。約1時間に約270回呼んで `429` は0回、rate limitのheaderはなかった。ログの保持は60日（公開資料）。**未確認:** `mailagent_key` での絞り込み（旧資料の `agent_key` は `400` で使えない） | S-7 | §24.1、§28.3、§44、`SPEC-110` `API-ADM-REC-006`、`SPEC-150` §39、`SPEC-180` §31 |
| `OPEN-MAIL-7` | bounce・complaintの実際の挙動、suppressionの自動登録。2026-12-09のS-1では、Outlook.com宛ての送信が201で受理された後、受信側がZeptoMail（JP）の送信IPをblock listで拒否し（`5.7.1`）、配送されなかった（ZeptoMailのlogでは「ポリシーのエラー」、理由 `ip-issues`）。同じS-1で、Gmail系と携帯会社のメールには届いた。ZeptoMailのlogはこの不達を「恒久的な不達」（hard bounce）に分類し、宛先は抑制リストに入らなかった。ZeptoMailには「自動メール抑制」の設定があり、2026-12-09の登録直後のアカウントでは無効であった（既定値とみられる）。入らなかったのはこの設定が無効だったためである。この設定は無効のままとすると決定した（§28.4 `EML-WHK-003`、2026-12-10）。**Hard bounceのpayload（2026-12-20、S-5。存在しない宛先への送信）:** event名 `hardbounce`、`event_data[0].object` は `hardbounce`、`details` は `reason`（今回は `bad-mailbox`）・`bounced_recipient`・`time`・`diagnostic_message`（受信側のSMTP応答の文。今回は `5.1.1`）を持ち、送信から約12秒で届いた。`client_reference` と `request_id` は送信時と一致した。`diagnostic_message` は受信側の自由な文でEmail address等を含みうるため、§28.4 のallowlisted reason以外は保存しない。自動メール抑制は無効のままで、hard bounceの後も抑制リストは0件だった。Soft bounce・Feedback loopの実際の送信でのpayloadは未確認（event名は `softbounce`・`fbl_compliant`。§27）。**確認済み（S-8。2026-12-21に記録）:** 存在しない宛先もSend Mail APIは `201` で受理し、2〜3秒後に `hardbounce` のWebhookが届いた（`.invalid` のdomainは `reason` が `uncategorized-bounce` で `5.4.4` のDNS error、null MXのdomainは `uncategorized-bounce` で `5.1.10`、存在しないmailboxは `bad-mailbox` で `5.1.1`）。抑制リストに手で入れた宛先も `201` で受理され、約2秒後に `hardbounce`（`event_data[].object` は `mailfailure`、`reason` は `email-suppression`、`554 5.1.8`）が届いた。§26の「request時に明確拒否」は起きない。自動メール抑制は無効のままで、hard bounceが4件起きても抑制リストへの自動の追加はなかった。Soft bounce・Feedback loopは誘発していない | S-8、S-5 | §28.4 |
| `OPEN-MAIL-8` | Agentの構成（Environment・用途ごとの数と名前）。2026-12-09時点では登録時の既定のAgentが1つだけあり、Environment・用途ごとのAgentは作られていない | 運営（M-4） | §24 `EML-RSD-003`、`SPEC-180` §31 |
| `OPEN-MAIL-9` | Neon AuthのSMTPをZeptoMailのSMTPで送れるか（確認メール、Email OTP、Magic Link）。**`development` で確認済み（2026-12-09〜10、S-2）:** Free planでもCustom SMTP providerを設定でき、3種類のメールが届いて完了まで通った（§5、`SPEC-180` §18.1）。未確認: `staging`（Neonのprojectが未作成）、Password resetのメール、port 465、期限切れのMagic Linkの扱い | S-2 | §5、`SPEC-180` §18.1 |
| `OPEN-MAIL-10` | 送信ドメインを `production` と `staging` で兼ねるか。2026-12-09時点で認証済みの送信ドメインは `staging` 用である | 運営 | §24.1 `EMAIL_FROM`、`SPEC-180` §31 |

Provider仕様が変わった場合、または上の確認の結果が前提と異なる場合、実装が黙ってfallbackしてduplicate send riskを増やしてはならない。重複送信・署名・provider correlationに影響する変更はSPEC-120の変更対象とする。

---

# Part XXI — 他仕様書との境界

## 57. SPEC-130 Admin / Staff

SPEC-120はNotification admin server operation / capability boundaryまでを定義する。

SPEC-130は以下を定義する。

- Notification list / failed filter UI
- detail / attempt history UI
- retry / recipient refresh confirmation UI
- cancel confirmation UI
- provider unknown / blockedの運用表示

SPEC-130は本書のretry precondition、Domain State、Capability、API pathを変更しない。

## 58. SPEC-140 Security

SPEC-140はSecret配置、PII retention / masking最終policy、CORS / CSRF / rate limit、webhook replay window等のSecurity Controlを定義する。

## 59. SPEC-150 Reliability

SPEC-150は通常retry backoff、worker cadence、max automatic attempt、alert threshold、Runbookを定義する。

ただし次は本書から変更してはならない。

- Unknown ResultではSend Mail APIを再度呼ばず、照合だけで確定する（`EML-IDM-002`）
- 22時間の照合期限の後はConsistency Reviewへ送る（§25.1）
- blocked conditionではblind retryしない
- Notification retryでBusiness Transactionを再実行しない

## 60. SPEC-160 Observability

SPEC-160はNotification generation / claim / recipient resolution / render / provider call / webhook / retry / cancelのlog / metric / audit schemaを定義する。

Email body全文、recipient Email全文、Secretを通常logへ出さない本書の境界を弱めてはならない。

---

# Part XXII — 上流仕様変更要求

## 61. Upstream Change Request

本仕様は既存 `Notification Request` State、`app.notification_requests`、Permission Matrix、Business Confirmation、API namespaceを変更せず具体化できる。

`SPEC-140` の共有rate limit（`UCR-140-003`、PR #41 のレビューによる `SEC-ABU-030`）に伴い、v2.3.0で `API-WHK-EML-001` に、`resend_webhook` のglobal ruleを署名検証の成功後・receipt dedupeの前に評価する規則を追記した。無効署名のrequestがglobal枠を消費しない。Notification State、API、Capabilityは追加・変更しない。

本書が起票する要求は次の1件である。

### UCR-120-001 — INCORPORATED

- **Status:** `INCORPORATED`（本改訂 v3.0.0、および「反映先」の各仕様書）。現在の契約は本文を正とし、本記録は経緯である。
- **対象:** SPEC-120（Part VII・VIII、§4、§5、§7、§25、§26、§31、§33、§36.2、§39〜§44、§48、§50、§55、§56、§59）。
- **現在の仕様（改訂前）:** Business Email ProviderはResendであり、Email APIのIdempotency Key（24時間保持）を必須利用していた。Unknown Provider Resultは、同じAttemptと同じkeyでProviderへ再要求して収束させ（同じkeyなら重複送信されない）、23時間のsafe cutoffを設けていた。WebhookはSvix方式（`svix-id` / `svix-timestamp` / `svix-signature`）で署名され、`email.sent` 等のeventでProvider Acceptanceを再照合していた。
- **要求する変更:**
  1. Business Email ProviderをZoho ZeptoMailに変える。アカウントのData Centerは日本（JP）である。
  2. Provider側の重複送信抑止を前提にしない。Delivery Attemptごとの相関keyをProvider Correlation Key（`client_reference`）とし、1 AttemptでSend Mail APIを呼ぶのは1回だけとする（`EML-IDM-002`）。
  3. 結果が不明（Unknown）なときは再送しない。署名検証済みWebhookの `client_reference` の一致、またはEmail Logs APIによるProvider Result Lookupで確定し、22時間で確定できなければ `BLOCKED` とし、Consistency Reviewへ送る。23時間のsafe cutoffは削除する。
  4. Webhookを `producer-signature`（HMAC-SHA256、Agent単位のAuthentication Key）で検証し、`webhook_request_id` でdedupeし、`mailagent_key` を照合する。pathを `/api/v1/webhooks/zeptomail` にする。Authentication Keyの入れ替えは受信側でcurrent / previousを最大24時間併用する。
  5. 設定を `ZEPTOMAIL_SEND_MAIL_TOKEN`、`ZEPTOMAIL_API_BASE_URL`、`ZEPTOMAIL_WEBHOOK_AUTH_KEY`、`ZEPTOMAIL_WEBHOOK_AUTH_KEY_PREVIOUS`、`EXPECTED_ZEPTOMAIL_MAILAGENT_KEY` にする。
  6. Rate Limitのclass ID `resend_webhook` と値は変えない（歴史的な識別子と注記する）。
- **理由:** プロジェクト所有者が、メール配信ProviderをResendからZeptoMailに変えると決めた（2026-11-17）。ZeptoMailの公開資料にはIdempotency Keyの記載がなく、同じkeyでの再要求による収束が成立しない。
- **変更しない場合の影響:** 実装がResendの冪等性を前提にしたままZeptoMailを呼び、結果が不明なときの再要求で購入確認等が二重に届く。Webhookの署名を検証できない。
- **影響を受ける可能性がある仕様書:** SPEC-000、010、020、040、050、060、100、110、130、140、150、160、170、180、190、200（「反映先」のとおり。SPEC-000は変更しない）。
- **反映先:** 本書 v3.0.0、`SPEC-150 v3.0.0`、`SPEC-140 v2.10.0`、`SPEC-180 v2.12.0`、`SPEC-160 v2.13.0`、`SPEC-170 v2.19.0`、`SPEC-110 v2.25.0`、`SPEC-200 v3.6.0`、`SPEC-130 v2.5.0`、`SPEC-190 v2.4.0`、`SPEC-010 v2.1.0`、`SPEC-100 v2.13.0`、`SPEC-020 v2.2.0`、`SPEC-040 v2.2.0`、`SPEC-050 v2.5.0`、`SPEC-060 v2.2.0`。`SPEC-000` §23は初期参考資料の内容を記録した経緯の節なので変更しない。
- **決定（プロジェクト所有者、2026-11-17）:** M-1 案A（結果が不明でも再送しない。`client_reference` で照合し、未解決はReviewへ回す）。M-5 案A（Rate Limitのclass ID `resend_webhook` と値を変えない）。M-6 ②（受信側でAuthentication Keyのcurrent / previousを併用する）。
- **決定（利用者、2026-12-09）:** spikeの結果を待ってから本改訂をmergeする。照合の時間割は形を維持し、同じkeyでの再要求を照合（Webhookの受信待ち・Provider Result Lookup）に置き換え、22時間で `BLOCKED` とReviewにし、23時間のcutoffを削除する。Webhookのpathは `/api/v1/webhooks/zeptomail`。設定名は5の案。SPEC-120・SPEC-150はMAJOR、ほかの仕様書はMINORとする（`SPEC-000` §7）。
- **決定（利用者、2026-12-10）:** ZeptoMailの「自動メール抑制」は無効のままとする（G-d7）。受信側のpolicyによる拒否もhard bounceに分類されるため、有効にすると正しいaddressの宛先が以後送信されなくなるおそれがある（§28.4、`OPEN-MAIL-7`）。
- **決定（利用者、2026-12-10）:** `SPEC-110` `API-ADM-REC-006` の照合は、Jobが `UNKNOWN_RESULT` の間だけとし、22時間で `BLOCKED` になった後には広げない（G-d6）。`BLOCKED` の後は `EML_PROVIDER_RESULT_UNRESOLVED` のConsistency Reviewで扱う（§25.1）。（2026-12-23に変更。下の追記）
- **決定（利用者、2026-12-21）:** Unknown Resultの照合にZeptoMailのEmail Logs API（Provider Result Lookup）を使わず、署名検証済みWebhookだけで照合する（G-d10）。S-7で、ログの行に `client_reference` が載らず、`client_reference` による絞り込みが完全一致ではないため、照会の結果がそのAttemptの送信であることを確かめられないと分かった。照合が要るのは `request_id` を受け取れなかった場合であり、`request_id` による照会もできない。使う場合は、OAuthのrefresh token（S1 Critical）とZohoのaccounts serverという新しいprovider domainが加わる。受理された送信には配送結果のWebhookが届くことをS-0・S-5・S-8で確認しており、22時間で確立できなければConsistency Reviewへ送る（§25.1）。Webhookの再配信は、S-5（2026-12-22）では最初の配信から +70分までの3回で、その後約30.7時間届かなかった。受信側が止まった間のeventが後から届くことを前提にせず、その間のUnknown ResultもReviewで扱う（§28.3）。このため要求する変更の3の「またはEmail Logs APIによるProvider Result Lookup」は採らない（§2、§4、§24.1、§27、§28.3、§31.3、§43、§44、§56、`OPEN-MAIL-6`、`SPEC-110` `API-ADM-REC-006`、`SPEC-140` §44・`SEC-EML-005`、`SPEC-150` `REL-EML-009`・§53、`SPEC-160` §12・§29・§49、`SPEC-170` §17.2・§43、`SPEC-180` §3.1・§26・§31・§56.1、`SPEC-200` `ACC-EML-007`）。
- **決定（利用者、2026-12-21）:** ZeptoMail Webhookの `ts` の許容を、過去24時間・未来300秒とする（G-d9）。S-5で、再配信は最初の配信の `ts` と署名のまま +10分・+30分・+70分に届くと分かり、300秒では正しい再配信を拒否するためである。許容内のreplayは `webhook_request_id` のdedupeで防ぐ（§28、`SPEC-140` `SEC-EML-013`、`SPEC-150` `REL-TMO-001`、`SPEC-170` §19・§44・§47、`SPEC-180` §29）。Stripeの300秒は変えない。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-22）:** §25.2 を加え、Business DBを復元した後は、Email Workerを止めたまま `CLOSED` 以外のJobを `BLOCKED` とし、`EML_PROVIDER_RESULT_UNRESOLVED` Consistency Reviewへ送るとした。復元点より後の送信の記録は復元したDBに残らず、ZeptoMailには重複送信の抑止もProvider Result Lookupもないため、復元したDBだけから再送してよいかを判定できない。State・Case reason・API・Capabilityは追加・変更しない。
- **追記（PR #166 のレビューによるspikeの記録の訂正、利用者の決定、2026-12-22）:** 再配信の記述を観測した範囲に改めた。確かめたのは `404`・`503` を返したときの再配信と、`503` を返し続けた1件で約30.7時間のうちに3回を超える再配信がなかったことだけである。§28.3 と `OPEN-MAIL-4`、G-d10 の理由を、受信側が止まった間のeventが後から届くことを前提にしない書き方にした。規則は変えない。
- **追記（PR #165 のレビュー、2026-12-22）:** provider callの途中（Jobが `CLAIMED`）に届いてAttemptに一致したreceiptを、`email_delivery_attempt_id` を設定した `UNMATCHED`（未適用）として残し、`REL-WHK-009` の再照合と `REL-EML-009` のprobeで再評価するとした（§28.2、§28.3、§41）。複数の要素を持つWebhook requestは、要素とevent名の対応が確かめられるまで適用せず、receiptを `IGNORED`（`UNPAIRED`）で残すとした（§28.1。位置で対応づける規則は削除した）。
- **追記（PR #165 のレビュー、2026-12-22）:** §25.2 に、復元後は §8.4 の生成漏れrecoveryも止め、復元したDBのsource Business stateの欠けた通知は1回の検出で `BLOCKED` として補完することを加えた。Consistency Reviewの理由コードを、Canonical Owner（`SPEC-150` §43）の `EML_PROVIDER_RESULT_UNRESOLVED` に揃えた（それまでの §25.1、§28.3 等にあった、`EML_` ではなく `EMAIL_` で始まる表記は誤記）。
- **追記（PR #165 のレビュー、2026-12-22）:** §28.3 の自動の適用に、Jobが `UNKNOWN_RESULT` で22時間の期限内であることを加え、§30.1 のlock orderで再検証してから適用するとした。期限を過ぎて `BLOCKED` になったJobには、遅れて照合されたeventを自動で適用せず、receiptを `IGNORED` として残し、Consistency Reviewの根拠にする（G-d6）。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-22）:** Webhookのreceiptを `event_message` の要素ごとに1行とし、`(provider_event_key, event_index)` でUNIQUEにした（§28.1、§41）。1 requestに複数のeventが載ってもeventごとに保存・照合する。receiptに `provider_correlation_key`（§25 の形式に合う `client_reference` だけ）を加え、`UNMATCHED` のreceiptを後から照合し直せるようにした（§28.2、`SPEC-150` `REL-WHK-009`）。State・API・Capabilityは追加・変更しない。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-23）:** G-d6を変えた。22時間の期限、またはBusiness DBのrestoreで `BLOCKED` になったJobに、同じAttemptに一致した署名検証済みのWebhook receiptがある場合、Administratorが `SPEC-110` `API-ADM-REC-006` を明示的に実行したときだけ、Attemptを `ACCEPTED`、Notificationを `SENT`、Jobを `CLOSED` へ進めてよいとした（§25.1、§25.2、§28.3 の「`BLOCKED` のJobの照合」、§36.2）。それまでは、受理の証拠が見つかってもNotificationを `SENT` へ収束させる操作がなかった。自動で適用しないこと、retryable pathへ戻さないこと、Caseを `API-ADM-REC-007` でresolveすることは変えない。State・Case reason・API・Capabilityは追加しない（`SPEC-110` `API-ADM-REC-006`、`SPEC-130` §41・§43.8、`SPEC-150` `REL-EML-010`・§53、`SPEC-170` §43）。
- **追記（PR #165 のレビュー、2026-12-23）:** §25.2 の2に、復元したDBのresult `PREPARED` のAttemptを `UNKNOWN` にすることを加えた。復元点より後にそのProvider Correlation Keyで送信されていたおそれがあり、`PREPARED` のままでは、受理を示すreceiptが届いても §28.3 の「`BLOCKED` のJobの照合」で収束できないためである（`provider_called_at` の有無は復元点の時点の値であり、その後の送信を否定しない）。§28.3 に、22時間の期限を過ぎてから期限の処理が `BLOCKED` にするまでの間に届いて一致したeventも、適用せずに `IGNORED`（`email_delivery_attempt_id` あり）として残すことを加えた。State・API・Capabilityは追加しない（`SPEC-150` `REL-EML-010`・§39、`SPEC-170` §43、`SPEC-180` §67）。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-23）:** Business DBの復元後に、Review の判断だけに頼らず、`API-ADM-EML-004` の側でも再送を止めるようにした。§25.2 の2・3で `BLOCKED` にしたJobの `last_failure_class` を `RESTORE_UNVERIFIED` とし、そのJobのretryには、Administratorが復元点より後に送っていないことを確かめたという明示（requestの `restore_unsent_confirmed: true`）を必須とした（ないと `409 NOTIFICATION_NOT_RETRYABLE_NOW`）。retryが成立したら印を消す。検討した別案: 印のあるJobのretryを常に拒否する案。二重送信は確実に防げるが、復元点で送られていなかった通知を確かめた後でも送れなくなるため採らなかった。State・Case reason・Capability・error codeは追加しない。`last_failure_class` の値 `RESTORE_UNVERIFIED` と、`API-ADM-EML-004` のrequestの欄を加えた（`SPEC-130` §43.3、`SPEC-150` §39・§52、`SPEC-170` §43、`SPEC-180` §67）。
- **追記（PR #165 のレビュー、2026-12-23）:** §30 で `UNKNOWN_RESULT` のJobをclaimしないことにした。照合のprobeはProviderを呼ばないためleaseを要さず、Jobを `CLAIMED` にすると §28.3 の再検証（Jobが `UNKNOWN_RESULT`）を満たせないためである。probeは `FOR UPDATE SKIP LOCKED` で行を取得し、1つのshort transactionで照合する。§31.2・§32 に、`provider_called_at` を記録するtransactionでclaimの所有権と期限を確かめ、失っていれば送信を中止することを加えた。§34.2 のcancelの条件に、result `UNKNOWN` のAttemptがないことを加えた（`BLOCKED` のJobを含む）。State・API・Capability・error codeは追加しない（`SPEC-130` §43.6、`SPEC-150` `REL-EML-001`・`REL-EML-003`、`SPEC-170` §42・§43、`SPEC-180` §33）。
- **追記（PR #165 のレビュー、2026-12-23）:** `EML-WHK-002` の `mailagent_key` 不一致のreceiptを `event_type='AGENT_MISMATCH'` とし、照合に使う3列（`email_delivery_attempt_id`・`provider_message_id`・`provider_correlation_key`）をNULLにして、自動の照合と `API-ADM-REC-006` のどちらの根拠にもしないことにした（§28.3 の「`BLOCKED` のJobの照合」）。§30 に、22時間の期限の処理をprobeの回数と切り離し、次のprobeの予定をcadenceの次の時刻と期限の時刻の早い方にすることを加えた（`SPEC-140` `SEC-EML-019`、`SPEC-150` `REL-EML-009`、`SPEC-170` §43・§44）。State・API・Capabilityは追加しない。
- **追記（PR #165 のレビュー、2026-12-23）:** `RESTORE_UNVERIFIED` のJobのcancel（`API-ADM-EML-005`）にも、retryと同じく `restore_unsent_confirmed: true` を必須とした（ないと `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN`。§34.2）。復元点より後の送信の記録は残らないため、Attemptがなくても送られていたおそれがあり、確かめずに `CANCELED` / `CLOSED` にすると、送られていた通知を未送信と確定し、後から届いたreceiptも照合できなくなるためである（`EML-CAN-001`）。送っていた、または確かめられない場合は、Jobを `BLOCKED`、Caseをunresolvedのまま残すことを §25.2 に明記した（`SPEC-130` §43.6、`SPEC-150` §52、`SPEC-170` §43）。
- **追記（PR #165 のレビュー、2026-12-23）:** §32.1・§34.2 に、suppression cancellationは `RESTORE_UNVERIFIED` のJobを取り消さないことを加えた。自動の処理は復元点より後に送っていないことを確かめられないためで、Jobは `BLOCKED` + Case unresolvedのまま、Administratorが確かめてから `API-ADM-EML-005` で取り消す（`EML-CAN-001`、`SPEC-170` §43）。
- **残作業:** §56 の `OPEN-MAIL-1〜10` をspike・運営の作業で確定し、本書と関係する仕様書に反映する。実装（`packages/providers/resend` の置き換え、`packages/config` の設定名、Email Worker、Webhook受信）はL3-1aとL3-1b・L3-2で行う。
