---
spec_id: SPEC-070
title: Order and Payment Specification
version: 2.9.0
status: provisional
depends_on:
  - SPEC-000
  - SPEC-010
  - SPEC-020
  - SPEC-030
  - SPEC-040
  - SPEC-060
related_specs:
  - SPEC-050
  - SPEC-080
  - SPEC-090
  - SPEC-100
  - SPEC-110
  - SPEC-120
  - SPEC-130
  - SPEC-140
  - SPEC-150
  - SPEC-160
  - SPEC-170
  - SPEC-180
  - SPEC-200
---

# 070 Order / Payment Specification

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるOrder生成、Stripe Checkout、Payment lifecycle、Stripe Webhook、支払確定、失敗・取消・期限切れ、Refund、冪等性、外部決済とBusiness Databaseの整合性、および購入確定時のDomain effect境界を定義する。

本書は `SPEC-010`〜`SPEC-060` の上流仕様を変更または弱化せず、そこで確定したSystem Boundary、System of Record、Functional Requirement、Order / Allocation / Ticket / Karaoke / GoodsのState Machine、User Flow、Authentication / Authorization / Ownership Ruleを、Order / Payment処理として実装可能かつ追跡可能なRuleへ具体化するCanonical Ownerである。

本書がCanonical Ownerとなるのは少なくとも以下である。

- OrderとStripe Payment lifecycleの対応
- Stripe Checkout Session生成・再生成Rule
- Stripe Checkoutに送る金額・通貨・Order correlationの権威境界
- Browser ReturnとBusiness Confirmationの分離
- Webhook署名検証とEvent処理規則
- Stripe Event / Checkout Session / PaymentとOrderのcorrelation
- Payment idempotencyと並行処理規則
- Order payment transition trigger
- Payment failure / cancel / expiration / retry / resume
- Refundのfinancial lifecycle
- Payment consistency failureとRecovery境界
- Entry / Karaoke / Goods購入確定時にPayment処理から要求するDomain effect境界
- Payment failure時のAllocation / Hold解放trigger
- Stripe Receipt情報との論理関係
- Stripe障害時のPayment behavior
- Payment関連のAdministrator authorization boundary

本書は、API Endpoint / HTTP Status、DB Table / Column / Index / SQL、Page / Route、Karaoke Holdの具体時間、Ticket QR、Administrator / Staff個別画面、Recovery Runbook、Audit Event schemaをCanonicalには定義しない。

## 2. 適用範囲

本書は次のOrder Purposeへ適用する。

- `ENTRY_TICKET_PURCHASE`
- `KARAOKE_PURCHASE`
- `GOODS_PURCHASE`
- `ENTRY_GOODS_PURCHASE`（Entry TicketとGoodsを含む複合Order。`SPEC-030` §11.9）

本書のPaymentはStripe Checkoutによる一回払いだけを対象とする。Subscription、分割払い、Karaokeを含むCross-domain cart、独自カード入力画面、Browser側でのPayment confirmationは対象外である。

上流仕様に追加のPayment Method要件が存在しないため、本仕様のStripe Checkoutは**card paymentのみ**をCanonicalとする。Payment Method追加は本書の単なる実装設定変更ではなく、Payment failure / pending / refund semanticsへの影響を確認する仕様変更として扱う。

## 3. 前提・依存仕様

本書は以下へ直接依存する。

- `SPEC-000`: Canonical Owner、依存関係、Upstream Change Request、正式仕様と実装フェーズの分離
- `SPEC-010`: Stripe / Hono API / Business Databaseの責務、System of Record、`INV-010-*`
- `SPEC-020`: `FR-TKT-*`, `FR-KRK-*`, `FR-GDS-*`, `FR-MYP-*`, `FR-ADM-*`, `FR-XFN-*`
- `SPEC-030`: Order / Allocation / Karaoke Hold / Reservation / Ticket / GoodsのState Machine、`BR-*`, `DI-030-*`
- `SPEC-040`: 購入、Pending、Failure、Retry、Resume、Recoveryの `UF-*`
- `SPEC-060`: Authentication、Business Profile resolution、Ownership、Role / Permission、`AR-*`

`SPEC-050` は `PG-TKT-001`, `PG-KRK-003`, `PG-GDS-002`, `PG-XFN-001`, `PG-MYP-003〜004` 等のPage / Route /表示境界のTraceabilityにのみ参照する。本書はPage ID、URL、Routeを変更しない。

## 4. Canonical Terms

| Term | 本書での意味 |
|---|---|
| Payment Authority | Stripeが保持し、本システムが署名検証済みWebhookまたはServer-to-server Stripe API取得で検証した外部決済結果 |
| Business Confirmation | Payment Authorityを根拠とし、Order Purposeに必須のDomain effectとOrder `CONFIRMED` がBusiness Databaseへ一貫して成立した状態 |
| Browser Return | Stripe CheckoutからBrowserが本システムへ戻った事実。Payment Authorityではない |
| Checkout Attempt | 1 OrderについてStripe Checkout Sessionを生成し、その生成結果を追跡する論理的なPayment-side attempt |
| Active Checkout | そのOrderについてCustomerが現在支払操作に使用してよい、Business Databaseへ正規にcorrelate済みのStripe Checkout Session |
| Payment Binding | Order / Checkout Attempt / Stripe Checkout Session / Stripe Payment object間のServer-sideで永続化された論理関連 |
| Webhook Receipt | Stripe Event ID、受信・署名検証・処理結果を重複判定可能に追跡する論理記録 |
| Business Cause | 同じDomain effectを最大1回だけ発生させる原因。Checkout生成、Payment success、Refund request等で個別に定義する |
| Payment Deadline | 当該Checkoutの支払期限。Stripe上のSession作成時刻 + 30分（§11）。Customerへ示す期限であり、Checkout activationの時間条件と失効の照合の基準とする。StripeはこのあともSessionの `expires_at` まで支払を受け付け（DBとStripeの時計が一致していれば最大で約60秒後。Stripeの時計がDBより遅れていればその分さらに後になり、§11 の条件はこの差の上限を定めない）、その間にSessionが支払済みで完了した支払も期限内の支払とする（`PAY-CHK-007`） |
| Refund Record | Orderの支払済みPaymentに対する金融上のRefund要求とProvider結果を追跡するPayment-side record |
| Financial Refund | Stripe上で支払金額を顧客へ返金する金融処理。Ticket / Reservation / Goods取消そのものではない |
| Consistency Failure | Stripeの権威ある状態とBusiness DatabaseのOrder / Allocation / Hold / Entitlementが安全に自動一致しない状態 |

## 5. Rule ID体系

本書のNormative Ruleは以下のPrefixを用いる。

| Prefix | Category |
|---|---|
| `PAY-ORD-*` | Order / amount / Customer / purpose |
| `PAY-CHK-*` | Checkout Session / start / retry / expiry |
| `PAY-BRW-*` | Browser Return / status read |
| `PAY-WHK-*` | Webhook / Event / signature / correlation |
| `PAY-CFM-*` | Purchase confirmation / Domain effect |
| `PAY-FLR-*` | Failure / cancel / expiration |
| `PAY-IDM-*` | Idempotency / concurrency |
| `PAY-RFD-*` | Refund financial lifecycle |
| `PAY-REC-*` | Consistency / recovery boundary |
| `PAY-AZ-*` | Authentication / Authorization |
| `PAY-SEC-*` | Payment-specific security |

同一Rule IDを別の意味へ再利用してはならない。

# Part I — Order / Payment Model

## 6. Order StateとPayment上の意味

`SPEC-030` のOrder Stateをそのまま使用し、追加・改名・禁止遷移の緩和を行わない。

| Order State | Payment上の意味 | Payment側で許可する通常操作 |
|---|---|---|
| `PREPARED` | Orderと必要な一時確保は存在するが、Customerが使用可能なActive Checkoutをまだ確立できていない | 同一Checkout Attemptの回復、条件を満たすCheckout生成 / 再生成、支払前取消・失効 |
| `AWAITING_PAYMENT` | Active CheckoutがBusiness Databaseへcorrelate済みで、権威ある最終Payment outcomeまたはBusiness Confirmationを待つ | 状態照合、Webhook処理、明示cancel、expiry処理 |
| `CONFIRMED` | Payment Authorityと必須Domain effectが一貫して成立済み | read、Receipt、Refund。再確定は禁止 |
| `PAYMENT_FAILED` | 当該Orderの支払が成立しないことが権威的かつ最終的に確定済み | readのみ。再購入は新Order |
| `CANCELED` | 支払確定前に正規の取消が成立し、支払可能性と一時確保を終了済み | readのみ。再購入は新Order |
| `EXPIRED` | Payment Deadline、支払前資源有効期限、またはCheckout Sessionの有効期限（Payment Deadlineの前のSessionの失効を含む。`PAY-FLR-003`）が終了し、一時確保を終了済み | readのみ。再購入は新Order |
| `REVIEW_REQUIRED` | 支払または内部反映を安全に自動確定できない | 状態照合、専用Recovery。通常Checkout再開は禁止 |

**PAY-ORD-001:** `CONFIRMED` / `PAYMENT_FAILED` / `CANCELED` / `EXPIRED` を通常処理で `PREPARED` / `AWAITING_PAYMENT` へ戻してはならない。

**PAY-ORD-002:** `REVIEW_REQUIRED` からの遷移は `SPEC-030` で許可された `CONFIRMED` / `PAYMENT_FAILED` / `CANCELED` だけとし、本書のPayment処理が新しい遷移を追加してはならない。

## 7. Order Customer / Purpose / Amount Authority

**PAY-ORD-003:** Purchase開始RequestごとにHono APIは `SPEC-060` に従いIdentityをServer-sideで検証し、一意に解決したBusiness ProfileをOrder Customerとする。Client指定 `user_id` / `profile_id` / owner / Customer flagをOrder Customerへ採用してはならない。

**PAY-ORD-004:** Order Purposeは作成時にServer-sideが含まれるOrder Itemから決定し、`ENTRY_TICKET_PURCHASE` / `KARAOKE_PURCHASE` / `GOODS_PURCHASE` / `ENTRY_GOODS_PURCHASE` のいずれか1つとして確定し、作成後に変更しない。Clientが指定したPurposeを採用してはならない。`KARAOKE_PURCHASE` のOrderはEntry Ticket / Goods Order Itemを含まない。

**PAY-ORD-005:** Payment amountはOrder ItemのServer-side購入時価格Snapshotと数量から算出する。Clientから受け取るprice、subtotal、total、currency、discount、payment resultを権威値にしない。

**PAY-ORD-006:** 1 Order内の全Order Itemは同一currencyでなければならない。複数currencyを含むOrderはCheckoutへ進めない。

**PAY-ORD-007:** Order totalは通貨の最小単位による整数として、各Order ItemのSnapshot amount × quantityの合計から計算する。浮動小数点でPayment totalを確定してはならない。Order Item Snapshotの単価と小計、Order totalは `SPEC-030` `BR-SAL-011` の金額の上限（通貨によらず、通貨の最小単位で99,999,999以下）を満たす。合計が上限を超えるOrderは作らず、購入開始を拒否する（`SPEC-110` §28、`UCR-030-006`）。

**PAY-ORD-008:** 販売ConfigurationがOrder作成後に変更されても、既存Order Item Snapshot、Order total、currencyを暗黙に更新しない。

## 8. Stripe Payment構成

本システムのStripe Checkoutは次をCanonicalとする。

- Checkout Session `mode = payment`
- Payment Methodはcardのみ
- Line item金額・数量・currencyはOrder Item SnapshotからServer-sideで生成
- Line itemの名称はOrder Item Snapshotの名称（`SPEC-100` §17 `item_name_snapshot`）をそのまま使い、切り詰め・置換・補完・販売設定の現在の名称での置き換えをしない。Snapshotの名称は `SPEC-030` `BR-SAL-010` を満たす（反する名称のSnapshotは作られない。`SPEC-110` §28）。決済Provider Adapterは `BR-SAL-010` を満たす名称を理由にCheckout Sessionの作成を拒否してはならず、Adapterが名称を検証する場合も `BR-SAL-010` より狭い条件を設けない（`UCR-030-005`）
- Line itemの単価・数量と、Checkout Sessionの `amount_total` が一致すべきOrder totalは、Order Item SnapshotとOrder totalの値をそのまま使い、丸め・切り詰め・分割をしない。`SPEC-030` `BR-SAL-011` の金額の上限（通貨の最小単位で99,999,999以下）の対象は、単価、小計（単価×数量）、Order totalの3つの金額だけであり、数量には金額の上限をかけない。数量は既存の範囲（`SPEC-110` `API-PUR-CART-001`・`API-PUR-ENTRY-001` の1〜2,147,483,647。Karaokeは1。`SPEC-100` §17 の `quantity integer`）に従う。単価・小計・Order totalは金額の上限を満たし、数量は `integer` の範囲にあるため、いずれもJavaScriptの安全な整数（2^53 − 1）に収まる。Checkout Sessionの作成の入力を組み立てる変換（DBの `bigint` を数値へ変える処理を含む）と決済Provider Adapterは、`BR-SAL-011` を満たす単価・小計・Order totalと、既存の範囲にある数量を理由にCheckout Sessionの作成を拒否してはならない。金額を検証する場合も `BR-SAL-011` より狭い条件を設けず、数量を検証する場合も既存の範囲より狭い条件を設けない。`BR-SAL-011` に反する金額（DBのCHECK `SPEC-100` `DB-MNY-003` により通常は存在しない）はStripeへ渡さない（`UCR-030-006`）
- 本システムはStripe Connectを使わない。各環境のStripe Webhook endpointは自アカウントのEventを受ける設定とし、connected accountのEventを受ける設定にしない（`SPEC-180` §30）。Webhookの送信元が当該環境の自アカウントであることは、環境ごとに別のStripe accountと別のwebhook signing secret（`SPEC-180` §8.1、`INF-ENV-002`）による署名検証（§16）で保証する。トップレベルの `account` が欠落・nullのいずれでもないEvent（値の形を問わない）は自アカウントのEventとして扱わず、§17.1 手順3で拒否する（`PAY-WHK-015`）。したがってWebhook Receiptの `stripe_account_id`（`SPEC-100` §22）には値を入れない
- Stripe側に存在する価格値、Browser input、query parameterをBusiness DatabaseのOrder amountより優先しない
- promotion code、subscription、installment、Karaokeを含むcross-domain cartは本仕様のPayment capabilityに含めない
- `success_url` / `cancel_url` は `SPEC-050` の既存Page / Routeへ接続するだけであり、Order stateの権威入力にはしない

**PAY-ORD-009:** Stripe Checkout Sessionの `amount_total` / currencyがOrder Snapshotと一致しない場合、支払確定を行わずConsistency Failureとして扱う。

# Part II — Purchase / Checkout Start

## 9. 共通Purchase start sequence

Entry / Karaoke / GoodsのPurchase startは論理的に以下の順序で行う。

1. Authentication / Email verification / Session検証
2. Business Profile一意解決
3. `purchase.start` authorization
4. 販売期間・Sale Control・Purchase Limit・capacity / inventory / Slot availability等のDomain Rule再評価
5. 必要なEntry / Goods AllocationまたはKaraoke Holdを排他的に成立
6. Order / Order Itemを `PREPARED` としてBusiness Databaseへ永続化
7. Order Item Snapshotからamount / currencyを確定
8. Checkout Attemptを作成または既存未解決Attemptを再利用
9. Stripe Checkout Session生成
10. 生成結果とPayment BindingをBusiness Databaseへ永続化
11. 使用可能なSession URLとSession IDのcorrelationが永続化できた場合だけOrderを `AWAITING_PAYMENT` へ進める
12. BrowserへStripe Checkoutへの遷移情報を返す

**PAY-CHK-001:** Stripeへ到達可能なCheckout Sessionを作る前に、対応OrderがBusiness Database上で一意に追跡可能でなければならない。

**PAY-CHK-002:** Order / Allocation / Holdの永続化が失敗した場合、Stripe Checkout Sessionを生成してはならない。

**PAY-CHK-003:** Stripe Checkout Session作成成功後でも、Session IDとOrderのPayment BindingをBusiness Databaseへ安全に永続化できていない間はCustomerへそのSessionをActive Checkoutとして提示してはならない。

## 10. Checkout Session correlation

Checkout SessionとOrderのcorrelationはServer-sideで次を満たす。

1. Checkout Attemptは1 Orderへ所属する。
2. Stripe Checkout Session IDはPayment BindingとしてBusiness Databaseへ保存される。
3. Stripeへ渡す `client_reference_id` と `metadata.order_ref` にはOrderの `public_ref` を、`metadata.checkout_attempt_ref` にはCheckout Attemptの `public_ref` を、Serverが補助correlation値として設定する（Webhookでの照合は `SPEC-150` `REL-PAY-018` の `SESSION_CORRELATION_MISMATCH`。値がない場合も不一致とする。`UCR-150-012`）。
4. `client_reference_id` / metadataだけを権威あるOrder lookupとして使用しない。
5. WebhookではまずStripe Session IDに対応するServer-side Payment Bindingを解決する。
6. metadata / client referenceは、Bindingとの不一致検出に使用する防御的なcross-checkであり、Bindingを上書きする入力ではない。
7. 1つのStripe Payment結果を複数Orderへbindしてはならない。

**PAY-CHK-004:** Clientが任意のOrder referenceをStripeへ直接設定できる経路を作らない。

**PAY-CHK-005:** Webhook上のSession IDが内部Payment Bindingへ一意に解決できない、または複数Orderへ解決される場合、Orderを確定せずConsistency Failureとする。ただし、Payment Bindingへ解決できない `checkout.session.expired` は、失効したSessionでは支払が成立しない（`PAY-CHK-007`）ため、Consistency Failureとせず、Receiptを `IGNORED` とする。Webhookでの扱い（Webhook Receiptの結果、Consistency Review Caseを作らないこと）は `SPEC-150` `REL-WHK-010` が定める（`UCR-150-012`）。

## 11. Checkout Session lifetime

本仕様のPayment Deadlineは**Checkout Sessionの作成成功時点から30分**とする（`UCR-070-001`）。

- Stripeへ送るSessionの `expires_at` は、Checkout Attemptの `provider_request_started_at`（`SPEC-100` §20。秒未満を切り捨てる）に30分と余裕60秒を足した時刻とする。同じAttemptの同じStripe idempotency keyによる再送（`PAY-CHK-008`）と照合でも、同じ値を送る。Sessionの作成時刻はStripeが決め、同じkeyの再送ではparamsを変えられないため、作成時点 + 30分ちょうどを事前に指定しない。
- Payment Deadlineは、Stripeが返したSessionの作成時刻（`created`）+ 30分とする（`SPEC-100` §21 の `checkout_session_created_at` と `payment_deadline_at`）。
- Payment Bindingを保存しOrderを `AWAITING_PAYMENT` へ進めるtransaction（`SPEC-110` §29 手順8〜11）は、Stripeが返した `expires_at` が送った値と一致すること、`created` + 30分が `expires_at` 以下であること、Payment DeadlineがDBの現在時刻より後であることを確かめる。DBの現在時刻は、lockを取得した後、状態遷移の直前に読む（transactionの開始時刻を使わない。`SPEC-110` §29 手順9）。いずれかが成立しない場合、そのSessionをActive CheckoutとしてCustomerへ提示せず、Orderを `AWAITING_PAYMENT` へ進めない（`PAY-CHK-003`）。
- 上の確認がcommit前に成立してOrderを `AWAITING_PAYMENT` へ進めた後、Checkout URLを返す直前にPayment Deadlineを過ぎていた場合（commitの前後の停止など）は、URLを返さず `409 STATE_CONFLICT` とする。既存のActive CheckoutのURLを再利用する場合も、返す直前に同じ確認を行う。このときcommit済みのPayment BindingとOrder `AWAITING_PAYMENT` は変えず、失効と解放は `SPEC-150` §42 の照合に任せる（`SPEC-110` §29 手順3・12）。
- このため、Stripe上のSessionの失効（`expires_at`）はPayment Deadlineと同じか、それより後になる。
- 起点から60秒を過ぎた後の同じkeyの再送（`SPEC-150` §21.2 のsame-key result recovery）は、そのkeyの保存済みの結果がなければ、送る `expires_at` が作成時点から30分未満になるため、下記のminimum expiry制約によりStripeに拒否される。この拒否は、そのkeyでSessionが作られていないことの確定に使わない（以前の呼出しで作られていても、保存済みの結果が検証より先に返ることをStripeの公開の契約は保証していない）。扱いは `SPEC-150` §21.2 による。
- Sessionの作成で、失効後の回復（Stripeの `after_expiration.recovery`）を有効にしない。有効にすると、失効したSessionの複製として、Payment Bindingのない別のSessionが作られ、明示cancel（§27）やExpiration（§28）の後に支払が成立しうる（`UCR-150-010`）。
- Stripe側のminimum expiry制約が変更され、30分を設定できなくなった場合は本仕様のPayment semanticsへ影響するため、単なる実装変更として吸収せずSPEC-070の変更対象とする。
- Karaoke Checkoutを開始する時点で、対応Karaoke Holdは少なくともPayment Deadlineまで支払権利を保持可能でなければならない。Holdの具体時間は `SPEC-090` が定義する。
- Entry / Goods AllocationもPayment Deadlineまで正規のPayment attemptを支えられる有効性を持たなければならない。

**PAY-CHK-006:** Checkout開始時点でAllocation / Holdの残存有効時間がPayment Deadlineまで届かない場合、そのOrderを `AWAITING_PAYMENT` へ進めてはならない。

**PAY-CHK-007:** Stripe上の当該Checkout Sessionが支払済みで完了した（Sessionの `status` が `complete`、`payment_status` が `paid`。§19 の1〜10の検証項目を満たす）支払を、**期限内の支払**とする。§19 の11・12（同じPaymentが別のOrderに使われていない、Allocation / Hold / Domain preconditionがまだ安全に確定可能）は、期限内かどうかの判定に含めず、確定のtransactionがlockの後に確かめる（`PAY-WHK-017`、`SPEC-150` `REL-PAY-017`）。Stripeは `expires_at` に達したSessionを `expired` とし、`expired` のSessionを `complete` にしない（`complete` と `expired` はどちらもSessionの終端の状態）。本仕様のCheckoutはcard paymentだけであり（§2）、StripeはSessionの支払が成功してからSessionを `complete`・`paid` にする。このため、支払の成功はSessionの完了の時点までに起きており、Sessionの完了は `expires_at` より前に限られる。後になりうるのはWebhookの到着や本システムが照合する時刻だけである。期限内かどうかはPayment AuthorityとしてのSessionの状態で判定し、Webhookの到着や照合の時刻を `expires_at` やPayment Deadlineと比べない。Payment Deadlineの後に完了したSessionの支払も期限内の支払である（`UCR-070-001`）。当該Sessionが支払済みで完了していない成功Payment（Sessionが `expired` など）は期限内の支払ではない（`PAY-CFM-009`）。Webhook到着時刻がPayment Deadline後であっても、Stripe上でSessionが支払済みで完了したことを検証できる場合は「Webhookが遅れた」ことだけを理由に失敗へ変換しない。ただし、対象Allocation / Holdが上流Domain Rule上すでに別取引へ再利用されている等、安全に権利確定できない場合は通常確定せずRecoveryへ送る（この判定は期限内の支払の判定ではなく、確定のtransactionの前提の確認である。`SPEC-150` `REL-PAY-017`）。

## 12. Checkout Session生成retry

Checkout生成のBusiness Causeは **`(Order, Checkout Attempt)`** とする。

各Checkout AttemptはStripe request idempotency keyを1つ持つ。具体的な保存Columnは `SPEC-100` が定義する。

**PAY-CHK-008:** 同じCheckout AttemptのNetwork timeout、response loss、5xx等に対するretryは同じStripe idempotency keyと同じOrder Snapshotを使用する。

**PAY-CHK-009:** Session生成結果が不明なまま別idempotency keyで2つ目のSessionを作ってはならない。まず同一Attemptの再送により既存Stripe結果を回復する。

**PAY-CHK-010:** 同一AttemptのStripe結果が「Sessionは作成されていない / 再利用不能」と安全に確定でき、Orderが `PREPARED`、Allocation / Holdが有効、販売Rule再評価も成立する場合だけ、新しいCheckout Attemptを同一Orderへ作成してよい。

「販売Rule再評価」は、当該Orderの各Order Itemの販売対象（Entry Ticket Offering、Goods）について、新しいCheckout Attemptを作るtransactionの判定時刻における販売期間（開始以後かつ終了前。half-open。`BR-SAL-003`）と販売制御（Sale Controlが `ENABLED`）だけを評価する。capacity・在庫・Purchase Limitは、当該OrderのAllocationが既に確保しているので評価しない（`BR-SAL-007`）。不成立なら新しいAttemptを作らず、Orderは `PREPARED` のままとする（取消・失効は既存の経路が扱う。§27・§28）。Order Item Snapshotの価格・数量・通貨は変えない（`PAY-ORD-008`）（`UCR-070-002`）。

**PAY-CHK-011:** 1 Orderについて同時にCustomerが支払可能なActive Checkoutは最大1つとする。

**PAY-CHK-012:** 有効なActive Checkoutがすでに存在する場合、reload / double click / parallel requestはそのSessionを再利用し、新しいSessionを作らない。

## 13. Checkout作成failure

Stripe Checkout Session生成が明確に失敗した場合:

- Orderを削除しない。
- Orderは `PREPARED` に留める。
- Entry / Goods AllocationまたはKaraoke Holdがまだ有効であれば同一OrderのCheckout retryを許可する。
- Orderを `CONFIRMED` / `PAYMENT_FAILED` としない。
- Checkout未開始を「支払失敗」と表示しない。

**PAY-CHK-013:** Allocation / Holdが `RELEASED` / `EXPIRED` 等となった後、同一 `PREPARED` Orderを新しい支払待ちへ進めてはならない。`SPEC-030` の許可遷移に従い当該Orderを `EXPIRED` または `CANCELED` とし、再購入はNew Business Attemptとして新Orderを作成する。

# Part III — Browser Return / Status

## 14. Browser Return Rule

**PAY-BRW-001:** Stripe CheckoutからBrowserがsuccess URLへ戻ったこと、query parameterにSession IDがあること、Stripe-hosted pageがsuccessを表示したことのいずれもOrder `CONFIRMED` のTriggerではない。

Browser Return時は:

1. `SPEC-060` に従い認証とOrder ownershipを確認する。
2. 新しいOrderを作らない。
3. Business Database上の同じOrderを取得する。
4. Order stateをそのまま利用者向けOutcomeへ変換する。

| Order State | Browser Return / Statusの意味 |
|---|---|
| `PREPARED` | Checkout開始が完全には成立していない。購入未確定 |
| `AWAITING_PAYMENT` | Payment / Webhook / Business Database反映待ち |
| `CONFIRMED` | Business Confirmation済み。成功表示可 |
| `PAYMENT_FAILED` | 当該Orderの支払は成立していない |
| `CANCELED` | 当該購入試行は取消済み |
| `EXPIRED` | 当該購入試行は期限切れ |
| `REVIEW_REQUIRED` | 自動確定できず確認・Recoveryが必要 |

**PAY-BRW-002:** `PG-XFN-001` Purchase Statusのreload / revisit / polling相当のreadは同一Orderを参照し、新Order、Checkout Session、Ticket、Reservation、Allocation、Goods fulfillmentを作成しない。

**PAY-BRW-003:** `CONFIRMED` 以外をBusiness Confirmationとして表示してはならない。

# Part IV — Stripe Webhook

## 15. Canonical Stripe Event set

本システムがPayment / Refund処理で購読するStripe snapshot Eventは以下をCanonicalとする。

| Event type | 用途 | Orderへの直接作用 |
|---|---|---|
| `checkout.session.completed` | Checkout完了を検知し、支払成功候補を検証 | 条件を満たせばBusiness Confirmationを試行 |
| `checkout.session.expired` | Session期限切れを検知 | 未支払を確認後 `EXPIRED` 候補 |
| `refund.created` | Stripe側Refund生成の検知・correlation | Order Stateは変更しない |
| `refund.updated` | Refund status / reference等の更新追跡 | Order Stateは変更しない |
| `refund.failed` | Refund失敗の明示検知 | Order Stateは変更しない |

card paymentでは単一のカード試行失敗をOrder terminal failureへ直結させない。Stripe Checkoutは同一Session内で再入力を許し得るため、個別のカード失敗だけでOrderを `PAYMENT_FAILED` にしてはならない。

`PAYMENT_FAILED` は、Server-side Stripe照合により「当該Orderについて成功Paymentが存在せず、かつ同じOrderから将来成功へ進み得るActive Checkoutも存在しない」ことが権威的に確定し、`EXPIRED` / `CANCELED` より `SPEC-030` 上の意味として支払不成立が適切な場合にのみ使用する。

**PAY-WHK-001:** 未購読Eventを受信しても、それだけを理由にOrder stateを変更しない。

**PAY-WHK-002:** Event set変更はPayment semanticsへの影響を確認してSPEC-070を更新する。Stripe Dashboardで任意Eventを増やしただけで新しいDomain transitionを発生させてはならない。

## 16. Webhook signature verification

Webhook受信では、Stripe SDK等の正規検証手段を用いてraw request body、`Stripe-Signature`、Server-only Webhook signing secretから署名を検証する。

**PAY-WHK-003:** 署名検証が成功したEventだけをStripeからの入力として扱う。

**PAY-WHK-004:** 署名検証失敗EventはOrder、Payment Binding、Refund、Allocation、Hold、Ticket、Reservation、Inventoryを更新するBusiness inputに使用しない。

**PAY-WHK-005:** JSON parse済みbodyを再serializeした値等、署名対象raw bodyと異なるpayloadで検証を代替してはならない。

**PAY-WHK-006:** Webhook routeは一般利用者のNeon Auth Sessionを送信元認証根拠としない。Stripe署名が外部送信元検証の根拠である。

## 17. Webhook receipt / Event idempotency

Stripe Event deliveryの同一性キーはStripe Event IDとする。

Webhook Receiptは論理的に少なくとも次の処理状態を区別する。

- `RECEIVED`: 署名検証済みで、処理開始前または処理中
- `PROCESSED`: 必要なBusiness effectが正常に成立済み
- `IGNORED`: 正規Eventだが本仕様上Business effect不要
- `FAILED_RETRYABLE`: Event自体は正規だが内部一時障害等で再処理が必要
- `REVIEW_REQUIRED`: 自動再処理だけでは安全に解決できない

**PAY-WHK-007:** 署名検証済みEventはEvent ID単位でWebhook Receiptとして重複判定可能に追跡する。

**PAY-WHK-008:** 同じEvent IDを再受信した場合、Receiptが `PROCESSED` / `IGNORED` なら既存結果を再利用し、同一Business effectを再実行しない。`FAILED_RETRYABLE` なら同じEvent / Business Causeとして安全に再処理し、新しいBusiness Causeへ置換しない。`REVIEW_REQUIRED` なら業務処理をしない（修復は `SPEC-150` §42）。`RECEIVED`（処理中、または処理していたprocessが途中で停止した）なら業務処理を重ねて開始せず、最後の更新から `SPEC-110` §32 手順9が定める時間を過ぎた場合に限り、1つの要求だけが同じEvent / Business Causeとして処理を引き継ぐ。引き継ぎはBusiness Cause単位の冪等性（`PAY-WHK-009`、`PAY-IDM-004`）を置き換えない。処理を引き継がれた要求は、Receiptの結果を確定しない（条件は `SPEC-110` §32 手順16）。HTTP応答は `SPEC-110` §32・§32.2 が定める。

**PAY-WHK-009:** 異なるEvent IDが同じCheckout Session / Refundを指すことがあるため、Event ID冪等性だけでOrder confirmation / Refundを保護してはならない。Business Cause単位の冪等性を追加で適用する。

### 17.1 Webhook Event処理順序

Webhookは論理的に次の順序で処理する。

1. raw request bodyとStripe signature headerを受領する。
2. Stripe Webhook signing secretで署名検証する。失敗時はBusiness処理へ進まない。
3. 署名検証の成功の後、payloadがJSONとして読めること、Eventがprovider eventの形（Event ID、Event type等。`SPEC-110` §32 手順5）を満たすこと、Eventの `livemode` が当該環境のStripe mode（`SPEC-180` §30）と一致すること、トップレベルの `account` が欠落またはnullであること（§8）を検証する。満たさないEventはWebhook Receiptを作らずに拒否し、`REVIEW_REQUIRED`・Consistency Review Caseにしない（`PAY-WHK-015`。応答は `SPEC-110` §32）。満たすEventのWebhook Receiptを同一Event IDでresolveする。
4. `PROCESSED` / `IGNORED` の重複Eventなら既存結果を返して終了する。`REVIEW_REQUIRED` の重複Eventは業務処理をせずに終了し、`RECEIVED` の重複Eventは `PAY-WHK-008` のとおり扱う。
5. Canonical Event typeへrouteする。
6. Stripe object IDからPayment Binding / Refund Record / OrderをServer-sideでcorrelateする。
7. 必要に応じStripe APIから現在object stateを取得し、Event到着順ではなく現在Authorityを再確認する。
8. Order / Refund current stateとBusiness Cause idempotencyを競合制御下で評価する。
9. 許可されたDomain transition / Payment-side updateだけを実行する。
10. 処理成功ならReceiptを `PROCESSED` または `IGNORED`、一時失敗なら `FAILED_RETRYABLE`、安全に自動解決不能なら `REVIEW_REQUIRED` として追跡する。
11. Provider retryを必要とする未完了処理を「処理済み」と偽装しない。具体的なHTTP応答・再送制御は `SPEC-110` / `SPEC-150` が定義する。

## 18. Event ordering

Stripe Eventの到着順序をDomain transition順序として信用しない。

**PAY-WHK-010:** Event `created` 時刻や受信順だけを「最新状態」の判定根拠にしない。

**PAY-WHK-011:** 同一Orderへ異なるEventが到着した場合、そのEventが指すStripe objectとBusiness Database上の現在Order stateを再評価し、現在状態から許可された遷移だけを実行する。

**PAY-WHK-012:** 先にsuccessを処理してOrderが `CONFIRMED` になった後、遅れてexpiry / failure相当Eventが到着してもOrderを失敗状態へ戻さない。

**PAY-WHK-013:** Orderが `PAYMENT_FAILED` / `CANCELED` / `EXPIRED` になった後にStripe側Payment successが検出された場合、禁止遷移で `CONFIRMED` へ変更せず、Consistency Review Caseを作成して支払済み・権利未成立の不整合として扱う。Caseのreason・`dedupe_key`、Webhook Receiptの結果は `SPEC-150` `REL-PAY-018`・`REL-REC-022` が定める。確定の根拠のPayment Bindingに成功Paymentとのcorrelation（`PAY-CFM-015`）を記録しない（`UCR-150-012`）。

## 19. Checkout success correlation / validation

`checkout.session.completed` を受信しても、以下の1〜10（4のうちOrderのPurposeを除く）をすべて検証できるまでPayment successとしてBusiness Confirmationへ進めない。11・12と、4のうちOrderのPurposeは、Business Confirmation transactionの中で、lockの取得の後に検証し、成り立たなければ確定しない（transactionの前には止めない。`PAY-WHK-017`、`SPEC-150` `REL-PAY-017`）。

1. Webhook署名が有効
2. Event environment（`livemode`）が当該システム環境のStripe modeと一致し、トップレベルの `account` が欠落またはnullである（§8。いずれも §17.1 手順3で確認する。満たさないEventはReceiptを作らずに拒否され、本節の検証へ進まない。`PAY-WHK-015`）
3. Checkout Session IDが一意なPayment Bindingへ解決
4. Binding先OrderのPurpose / Customer / Checkout Attemptが整合
5. Session `mode` がpayment
6. Sessionが正規にcompleteしている
7. `payment_status` がpaid
8. `amount_total` がOrder total Snapshotと完全一致
9. currencyがOrder currencyと完全一致
10. Server設定したOrder correlation metadataが内部Bindingと矛盾しない
11. 同じStripe Payment / Sessionが別Orderの成功原因として既に使われていない
12. Order PurposeごとのAllocation / Hold / Domain preconditionがまだ安全に確定可能

**PAY-WHK-014:** SessionのCustomer email、Browser表示名、Client reference等をOrder Ownerの本人性根拠にしない。

**PAY-WHK-015:** amount / currency / correlationの不一致は通常成功として補正せず、Orderが許可する場合 `REVIEW_REQUIRED`、Terminal OrderならConsistency Review Caseへ送る。Webhookでのreason・`condition`・Orderの扱い・Webhook Receiptの結果は `SPEC-150` `REL-PAY-018` が定める（`UCR-150-012`）。Eventの `livemode` が当該環境のStripe modeと一致しない場合と、トップレベルの `account` が欠落・nullのいずれでもない場合（§8）は、§17.1 手順3で拒否し、Webhook Receiptを作らず、`REVIEW_REQUIRED`・Consistency Review Caseにしない（応答は `SPEC-110` §32）。

**PAY-WHK-017:** 上の1〜10は、4のうちOrderのPurposeを除き、Business Confirmation transactionの前に確かめる（`SPEC-110` §32 手順3〜14）。OrderのPurposeは、呼ぶBusiness Confirmation transactionのPurposeとの比較であり、確定のtransactionがlockの取得の後に `SPEC-150` `REL-PAY-017` の `ORDER_PURPOSE_MISMATCH` で確かめる（transactionの前の検証はPurposeを理由に確定を止めず、成り立たない場合は下の11・12と同じく `REL-PAY-017` に従ってOrder・Consistency Review Case・Webhook Receiptを記録する。`UCR-150-011`）。11と12はBusiness Databaseの中の状態で、並行する確定・解放と競合するためlockの下でしか正しく判定できないので、Business Confirmation transactionがlockの取得の後に `SPEC-150` `REL-PAY-017` で確かめる（11は `PAYMENT_REFERENCE_CONFLICT`、12はEntryでは `ALLOCATION_NOT_HELD`・`OFFERING_COUNTER_INSUFFICIENT`。Karaoke・Goods・複合の12は、それぞれの確定の前に同条の表へ加える `condition`）。transactionの前の検証は、11・12を理由に確定を止めない。11・12が成り立たない場合は、確定せず、Order・Consistency Review Case・Webhook Receiptを `REL-PAY-017` に従って記録する（`UCR-150-011`）。11のうちCheckout Sessionが別のOrderに使われていないことは、Payment Bindingの一意性（`SPEC-100` `DB-PAY-002`）により3で確かめられる。

4のうち、Purposeは確定のtransactionがlockの取得の後に `SPEC-150` `REL-PAY-017` の `ORDER_PURPOSE_MISMATCH` で（transactionの前の検証の例外。`PAY-WHK-017`）、Checkout AttemptとOrderの関係はPayment Binding（`SPEC-100` §21 の `checkout_attempt_id -> order_id`）で確かめ、CustomerはSessionの値と照合しない（`PAY-WHK-014`）。6・7が成り立たない（server-to-serverで取り直したSessionが `complete`・`paid` でない）場合は、確定へ進まず一時失敗として扱う。5・8・9・10が成り立たない場合とPayment Bindingが非activeの場合の扱いは `SPEC-150` `REL-PAY-018` が定める（`UCR-150-012`）。

## 20. `checkout.session.expired`

`checkout.session.expired` 受信時は、対象Orderがまだ未確定であり、Stripe上に成功Paymentが存在しないことを確認する。Orderの状態ごとのWebhook Receiptの結果とConsistency Review Caseは `SPEC-150` `REL-PAY-019` が定める（`UCR-150-012`）。

- Order `AWAITING_PAYMENT` かつ成功Paymentなし: `EXPIRED` へ進め、Payment側triggerとして一時確保解放を要求する。
- Order `PREPARED`: 当該Sessionが正規Binding済みであること自体が状態不整合であるためRecovery対象とする（Orderを `REVIEW_REQUIRED` にする。`PAY-REC-001`）。
- Order `REVIEW_REQUIRED`: Orderを変えない（`REVIEW_REQUIRED` から `EXPIRED` への遷移はない。`PAY-ORD-002`）。回復は既存のReviewが扱う。
- Order `CONFIRMED`: 既存成功を保持し、expiry Eventで巻き戻さない。
- Order `PAYMENT_FAILED` / `CANCELED` / `EXPIRED`: 既存Terminal resultを再利用する。
- Stripe側成功とexpiryが矛盾（Orderが `AWAITING_PAYMENT` で、server-to-serverで取り直した当該Sessionが `status=complete` かつ `payment_status=paid`。`expired` のSessionは `complete` にならないため（`PAY-CHK-007`）、Stripeの契約からの逸脱か取り違えでしか生じない）: Consistency Review Case。

**PAY-WHK-016:** expiry Event処理でTicket / Reservation / Goods fulfillmentを作成してはならない。

# Part V — Business Confirmation

## 21. Confirmation共通Rule

Payment successのBusiness Causeは **`(Order, authoritative Stripe payment result)`** とする。

**PAY-CFM-001:** 同じBusiness CauseからOrder `CONFIRMED` を論理的に最大1回だけ成立させる。

**PAY-CFM-002:** Payment success Eventを受信しただけでは `CONFIRMED` にしない。Purposeに必須のDomain effectとOrder transitionが一貫して成立することを要求する。

**PAY-CFM-003:** Order `CONFIRMED` と必須Domain effectは、Business Databaseで可能な範囲を同一transaction境界として一括Commitする。具体的Transaction SQL / isolation / lockは `SPEC-100` が定義する。

**PAY-CFM-004:** 必須Domain effectの一部が成立しない場合、部分成功を `CONFIRMED` としてCommitしない。

**PAY-CFM-005:** 既存の正規Ticket / Reservation / Allocation / Goods stateが既に同じBusiness Causeから成立している場合、retryはそれを再利用し、新しい重複Entityを作らない。

**PAY-CFM-015:** Order `CONFIRMED` と同じtransactionで、確定の根拠のPayment Bindingに、Stripe上の成功Payment（PaymentIntentとCharge）とのcorrelation、支払の完了時刻、Receipt URLを記録する（`SPEC-100` `DB-PAY-008`、`UCR-070-004`）。値は、確定を呼ぶ経路（`SPEC-110` §32 手順13のWebhook、`SPEC-150` §42 の照合、`SPEC-110` `API-ADM-REC-004`）が、確定の前にStripeからserver-to-serverで取り直したCheckout Sessionと、そのPaymentIntent、そのPaymentIntentの `latest_charge` のChargeの値とする。Browserの戻り、Clientの入力、Webhookのpayloadだけの値を使わない。Checkout Sessionが支払済みで完了している（`PAY-CHK-007`）のに、PaymentIntentがない、PaymentIntentの `status` が `succeeded` でない、`latest_charge` がない、またはそのChargeの `status` が `succeeded` でない場合は、成功Paymentを確かめられないものとして確定へ進めない（一時失敗として扱い、Orderを変えない。Webhookでは `SPEC-150` §27 の内部retry、照合では次のcadenceで再評価する）。ただし、`checkout.session.completed` の処理（`SPEC-150` `REL-PAY-018`）で同条の表の `condition`（Payment Bindingの非active、Sessionの `mode`・金額・通貨・correlationの不一致）が成り立つ場合は、この一時失敗と同時に成り立っても、同条に従って確定のtransactionを呼ばずにReviewとする。表の判定は取り直したSessionとPayment Binding・Order・Checkout Attemptの値だけで決まり、確定しないため成功Paymentを確かめる必要がないからである（`UCR-150-012`）。既に別の値が記録されている場合と、同じPaymentIntent・Chargeが別のPayment Bindingにある場合は、確定せずReviewとする（`SPEC-150` `REL-PAY-017`）。既に `CONFIRMED` のOrder（`PAY-CFM-005`）の再試行では記録し直さない。

## 22. Entry Ticket confirmation

`ENTRY_TICKET_PURCHASE` のBusiness Confirmationでは、少なくとも以下を一貫して成立させる。

1. 対応Entry Sales Allocationが正規に当該Orderへ属し、必要数量分 `HELD`
2. Allocation `HELD -> COMMITTED`
3. Order Item quantityに対応する正規購入数量単位ごとにEntry Ticketを最大1件発行
4. 発行TicketのOwner = Order Customer
5. Ticket初期state = `VALID`
6. Order `AWAITING_PAYMENT -> CONFIRMED` または `REVIEW_REQUIRED -> CONFIRMED`

**PAY-CFM-006:** Allocationが不足、既に別原因へ使用、またはcapacity invariantを満たせない場合、支払済みであってもTicketを捏造して通常成功にせずRecoveryへ送る。

**PAY-CFM-007:** retryで `COMMITTED` Allocationを再度commitしたり、同じ正規購入数量単位へ2枚目のEntry Ticketを発行してはならない。

## 23. Karaoke confirmation

`KARAOKE_PURCHASE` のBusiness Confirmationでは、少なくとも以下を一貫して成立させる。

1. Orderに対応するKaraoke Holdが同じCustomer / Slotへ属する
2. 支払が期限内の支払（`PAY-CHK-007`）であり、Holdの有効条件を満たす
3. SlotがそのHoldに対応する `HELD`
4. Hold `ACTIVE -> COMMITTED`
5. Slot `HELD -> SOLD`
6. 同一Karaoke Order ItemからReservationを最大1件生成し `CONFIRMED`
7. 同一ReservationからKaraoke Ticketを最大1件生成し `VALID`
8. Reservation / Ticket Customer = Order Customer
9. Order `AWAITING_PAYMENT -> CONFIRMED` または `REVIEW_REQUIRED -> CONFIRMED`

**PAY-CFM-008:** Holdが期限切れ、解放済み、またはSlotが別Customerへ再販売済みの場合、Payment successだけを根拠にSlotを奪い返したり2件目のReservationを作成してはならない。

**PAY-CFM-009:** 期限内の支払に当たらない（当該Checkout Sessionが支払済みで完了していない。`PAY-CHK-007`）Payment success、Hold / Slot不整合、二重販売危険がある場合、Orderが `AWAITING_PAYMENT` なら `REVIEW_REQUIRED`、既にTerminalならConsistency Review Caseとし、通常成功を表示しない。

具体的なHold時間・Slot cancellation / resale ruleは `SPEC-090`、Recovery手順は `SPEC-150` が定義する。

## 24. Goods confirmation

`GOODS_PURCHASE` のBusiness Confirmationでは、少なくとも以下を一貫して成立させる。

1. Goods Sales Allocationが正規に当該Order / Goods Order Itemへ属し、必要数量分 `HELD`
2. Inventory invariantを満たす
3. Allocation `HELD -> COMMITTED`
4. Goods Order Item `PENDING_PAYMENT -> FULFILLABLE`
5. Customer = Order Customer
6. Order `AWAITING_PAYMENT -> CONFIRMED` または `REVIEW_REQUIRED -> CONFIRMED`

**PAY-CFM-010:** 在庫不足・Allocation不整合がある場合、支払済みであっても在庫を負数にしたりGoods Order Itemを無条件で `FULFILLABLE` にせずRecoveryへ送る。

**PAY-CFM-011:** retryでInventory committed quantityを二重増加させない。

### 24.1 Entry TicketとGoodsの複合Order confirmation

`ENTRY_GOODS_PURCHASE` のBusiness Confirmationでは、§22の全項目（対象Entry Ticket Order Itemの数だけ）と§24の全項目（対象Goods Order Itemの数だけ）を、同一のtransaction境界で一貫して成立させ、最後にOrder `AWAITING_PAYMENT -> CONFIRMED` または `REVIEW_REQUIRED -> CONFIRMED` とする。

**PAY-CFM-012:** 複合OrderでEntry Ticket側またはGoods側のいずれかが§22または§24の条件を満たせない場合、他方だけを通常成功として確定せず、Order全体を通常 `CONFIRMED` にしない。支払済みの場合はRecoveryへ送る（PAY-CFM-004、PAY-CFM-006、PAY-CFM-010の適用）。

**PAY-CFM-013:** 複合Orderが支払前に取消、失効、支払不成立となる場合、当該Orderに属する全てのEntry Sales AllocationとGoods Sales Allocationを一括して解放する。一部のAllocationだけを `HELD` のまま残してはならない（`BR-ORD-016`）。

**PAY-CFM-014:** 複合Orderでも、Stripe Checkoutのline itemはOrder Item Snapshotから生成し、`amount_total` はEntry TicketとGoodsの全Order Itemの合計と一致しなければならない（PAY-ORD-009）。

# Part VI — Failure / Cancel / Expiration

## 25. Failure分類

本仕様は以下を区別する。

| Situation | Orderの通常結果 |
|---|---|
| Checkout Session生成前のStripe API failure | `PREPARED` 維持 |
| Checkout生成結果不明 | `PREPARED` 維持し同一Checkout Attemptを回復。安全に解決不能なら `REVIEW_REQUIRED` |
| UserがCheckoutから離脱しただけ | `AWAITING_PAYMENT` 維持 |
| 個別card attempt failureだがSessionは再試行可能 | `AWAITING_PAYMENT` 維持 |
| 支払不成立が権威的かつ最終的に確定 | `PAYMENT_FAILED` |
| Customerが支払前に明示cancelし、Stripe側支払可能性も停止確認済み | `CANCELED` |
| Checkout / Payment Deadline経過、未支払かつSessionから今後支払が成立しないことを確認済み（`PAY-FLR-003`） | `EXPIRED` |
| Payment Deadlineの前にSessionが失効し（明示cancel（§27 の3）の失効によるものを含む）、その `checkout.session.expired`（§20）を処理して未支払と失効を確認済み（`PAY-FLR-003`） | `EXPIRED`（Payment Deadlineの前でもよい） |
| Webhook反映待ち | `AWAITING_PAYMENT` |
| Stripe successだが内部必須更新不可 | `REVIEW_REQUIRED` またはConsistency Review Case |
| Stripe/Auth一時障害で安全に最終判断不能 | 現在stateを保持、必要に応じ `REVIEW_REQUIRED` |

## 26. Checkout離脱

**PAY-FLR-001:** CustomerがBrowserを閉じる、戻る、cancel URLへ戻る等の行為だけではPayment failure / cancelを確定しない。

- Active Checkoutがまだ支払可能ならOrderは `AWAITING_PAYMENT`。
- Payment Deadlineまたは明示cancelまで一時確保を保持する。ただし、Payment Deadlineの前にSessionが失効し、`PAY-FLR-003` の条件（その `checkout.session.expired` をOrderが `AWAITING_PAYMENT` のうちに処理し、成功Paymentがないことと失効を確かめた）を満たした場合は、そのEventの処理で `EXPIRED` とし、`PAY-FLR-004` の解放を行う（`UCR-150-010`）。
- status readは同じOrderを参照する。

## 27. 支払前の明示cancel

Customerによる明示cancelはOwner authorizationを通過した同一Orderに対してのみ許可する。

1. Orderが `PREPARED` / `AWAITING_PAYMENT` であることを確認する。
2. `AWAITING_PAYMENT` ではStripe側に成功PaymentがないことをServer-sideで再確認する。
3. Active Checkoutがある場合、支払可能性を終了させるProvider operationを行い、その結果を確認する。手順（照会、失効、確認）、自動retry、Stripe idempotency keyは `SPEC-150` `REL-PAY-016` が定める（`UCR-150-010`）。
4. 支払成功がないことを確認できた場合だけOrderを `CANCELED` へ進める。
5. 対応Entry / Goods Allocationを `RELEASED`、当該Orderの `PENDING_PAYMENT` のGoods Order Itemを `CANCELED`（`SPEC-030` §16.3）、Karaoke Holdを `RELEASED` とし、Slotは `SPEC-030` / `SPEC-090` のRuleに従って戻す。

Entry・Goods・複合Orderの取消のHTTP応答（`PREPARED` でCheckout Attemptの結果が未確定の場合、Providerの結果が不明な場合を含む）は `SPEC-110` `API-ORD-002` が定める（`UCR-110-020`）。

**PAY-FLR-002:** Provider cancel / expire結果が不明なままAllocation / Holdを解放してはならない。支払可能性と資源再販売を同時に成立させ得る不明状態はRecovery対象とする。

## 28. Expiration

**PAY-FLR-003:** Payment Deadline到達後、Stripe Session / PaymentをServer-sideで照合し、成功Paymentがなく、かつ当該Sessionから今後支払が成立しないこと（Sessionが失効済みであること、またはProviderの操作で支払可能性を終了させたことをStripeで確認できた）を確かめてからOrderを `EXPIRED` とする。Payment Deadlineの後もSessionの `expires_at` までは期限内の支払が成立しうるため（`PAY-CHK-007`）、成功Paymentがないことだけを根拠に `EXPIRED` としない。確かめられない間はOrderを `AWAITING_PAYMENT` のまま保ち、`PAY-FLR-004` の解放を行わない（`SPEC-150` `REL-PAY-008`、`UCR-070-001`）。Payment Deadlineの前にSessionが失効し（明示cancel（§27 の3）の失効によるもの、Stripe側で `expires_at` より早く失効したものを含む。Webhookの処理は失効の原因を区別しない）、その `checkout.session.expired`（§20）をOrderが `AWAITING_PAYMENT` のうちに処理して、成功Paymentがないことと失効を確かめた場合は、そのEventの処理でOrderを `EXPIRED` とし、`PAY-FLR-004` の解放を同じBusiness operationで行う。明示cancelの失効による場合、取消の確定（`CANCELED`）より先にこのEventを処理したOrderは `CANCELED` にならない。取消の要求の応答は `SPEC-110` §30 の表が定め、終了を確認して手順4へ進んだ要求は「手順4で前提が変わった」行の `409 STATE_CONFLICT`、手順1の読取り（同じkeyの再送を含む）で `EXPIRED` を読んだ要求は終端Stateの行の `409 STATE_CONFLICT` になる。終了を確認できなかった要求（失効の応答の喪失と確認の照会の失敗が重なった場合など）は、Webhookが先に `EXPIRED` にしていても「未確定」の行の `424 STRIPE_TEMPORARY_FAILURE` になる（`UCR-150-010`）。

**PAY-FLR-004:** `EXPIRED` 成立と同じBusiness operationで、Entry / Goods Allocationを `RELEASED`、当該Orderの `PENDING_PAYMENT` のGoods Order Itemを `CANCELED`（`SPEC-030` §16.3）、Karaoke Holdを `EXPIRED` または上流Ruleに従う解放状態へ進める。

**PAY-FLR-005:** Expiration後に同じOrderを再決済へ戻さない。Customerが再購入する場合は現在の販売Ruleを再評価し、新Order / 新Allocation / 新Holdを作る。

## 29. Payment failure

**PAY-FLR-006:** 単一card attemptのdecline等、同じActive CheckoutでCustomerが再試行可能な失敗はOrder `PAYMENT_FAILED` のTriggerにしない。

**PAY-FLR-007:** Order `PAYMENT_FAILED` は、Stripeの権威ある現在状態から支払不成立が最終的であり、同一Orderに有効な成功Paymentも支払可能なActive CheckoutもないことをServer-sideで確認した場合だけ成立させる。

**PAY-FLR-008:** `PAYMENT_FAILED` へ進む際は当該Orderの `HELD` Entry / Goods Allocationおよび `ACTIVE` Karaoke Holdを上流Domain Ruleに従い解放し、`PENDING_PAYMENT` のGoods Order Itemを `CANCELED` にする（`SPEC-030` §16.3）。

# Part VII — Idempotency / Concurrency

## 30. Idempotency key一覧

「冪等にする」だけでなく、本仕様ではBusiness Causeごとに同一性を定義する。

| Operation | 同一Business Cause | 2回目以降に再利用するもの | 新規作成してはいけないもの |
|---|---|---|---|
| Checkout Session生成 | `(Order, Checkout Attempt)` | 同一Stripe idempotency key、同一Session結果 | 不明結果のまま別Session |
| Checkout start double-click | 同一 `PREPARED` Orderの有効Attempt | Active Checkout / Attempt | 新Order、新Allocation、新Hold |
| 支払前の明示cancel（§27 の3、`SPEC-110` §30 `API-ORD-002`）のCheckout Session失効（支払可能性の終了。他の経路の失効は `SPEC-150` `REL-PAY-016` の範囲外） | `(Order, Checkout Attempt)` の有効なPayment BindingのSession | 同一Stripe idempotency key（`checkout-expire:<Checkout Attemptの public_ref>`。`SPEC-150` `REL-PAY-016`）、同一Session | 別keyによる同じSessionの失効、終了の確認がないままの解放 |
| Webhook delivery | Stripe Event ID | Webhook Receipt処理結果 | 同Event由来の再更新 |
| Payment confirmation | `(Order, authoritative Payment result)` | 既存 `CONFIRMED` result、既存Entitlement | 重複Ticket / Reservation / Inventory commit |
| Status reload | Order reference + verified owner | 同一Order current state | 新Order / Checkout / Entitlement |
| Refund request | 内部Refund Record / Refund Business Cause | 同一Stripe Refund / provider result | 二重Refund |
| Refund webhook | Refund ID + Event ID | 既存Refund Record | 重複金融反映 |

## 31. Checkout generation concurrency

**PAY-IDM-001:** 同一Orderに対する並行Checkout startは、最大1件だけが新しいCheckout Attempt / Active Checkoutを確立できるようにする。

**PAY-IDM-002:** 競合した後続Requestは既存Attempt / Sessionを再取得して返すか、現在stateを返し、新しいOrderを作らない。

## 32. Webhook concurrency

**PAY-IDM-003:** 同じEvent IDの並行処理は1つの論理処理結果へ収束する。

**PAY-IDM-004:** 異なるEvent IDが同じOrderへ同時到着しても、Order current stateとPayment Bindingを競合制御下で評価し、許可State transitionを最大1回だけ成立させる。

**PAY-IDM-005:** successとexpiry / failure相当Eventが競合した場合、Event到着順ではなくStripeの現在のPayment / Session authorityと `SPEC-030` の許可遷移を評価する。

## 33. Entitlement idempotency

**PAY-IDM-006:** Entry Ticketは `(Order Item, 正規購入数量単位)`、Karaoke ReservationはKaraoke Order Item、Karaoke TicketはReservationを正規発行元として最大1件を維持する。

**PAY-IDM-007:** Goods Allocation commit / Inventory committed quantityの増加は同じOrder Item / Allocationから最大1回だけ成立させる。

具体的Unique Constraint / transaction / lock / isolationは `SPEC-100` が定義する。

## 34. Administrator operationとの競合

**PAY-IDM-008:** Administratorのrefund / recovery operationとWebhook処理が競合する場合も、Role authorizationがWebhookを上書きする根拠にはならない。Stripe Authority、Order current state、Refund Recordを同じBusiness Causeとして再評価する。

**PAY-IDM-009:** Administrator操作でWebhook idempotency record、Payment Binding、既存Payment resultを削除して「再実行可能」にしてはならない。

# Part VIII — Refund

## 35. Refund scope

本システムの通常Refund capabilityは、**`CONFIRMED` Orderに対するfull refundのみ**とする。

上流Requirementにpartial refund / partial entitlement cancellationが定義されていないため、通常UI / API operationとしてpartial refundを提供しない。

Stripe側で本システム外の操作等によりpartial refundが検出された場合:

- Order stateを変更しない。
- 自動でTicket / Reservation / Goodsの一部を取消さない。
- Refund Recordへ外部差分を記録し、Consistency Review Caseとして追跡する。
- どの権利を取消すかをPayment amountだけから推測しない。

**PAY-RFD-001:** Refundを理由にOrderを `PREPARED` / `AWAITING_PAYMENT` / `PAYMENT_FAILED` へ戻さない。

## 36. Refund authorization

Customer自己操作によるRefund開始は本仕様では提供しない。

通常Refund開始は:

1. verified Administrator Identity
2. active `ADMINISTRATOR` Role
3. `recovery.exception.execute` Capability
4. 本章で定義するRefund-specific precondition
5. Domain Rule / System Invariant成立

をすべて要求する。

`orders.manage.read` はOrder / Payment状態の参照だけを許可し、Refund実行権限を含まない。

**PAY-RFD-002:** `recovery.exception.execute` は本章のfull refund operationだけに明示的に適用する特権境界であり、任意amount、任意Order、Invariant bypassを許すgeneric superuser権限ではない。

## 37. Refund Record state

RefundはOrder Stateとは別のfinancial lifecycleを持つ。

| Refund State | 意味 |
|---|---|
| `REQUESTED` | Authorized refund requestをBusiness Databaseへ永続化済みだがStripe受付結果未確定 |
| `PENDING` | Stripe Refundが一意にcorrelate済みで、金融上の最終結果待ち |
| `SUCCEEDED` | StripeがRefund成功を権威的に示す金融上のterminal state |
| `FAILED` | StripeがRefund失敗または取消等、返金未成立を示す金融上のterminal state |
| `REVIEW_REQUIRED` | Stripe Refund結果自体を安全に自動確定できない |

```mermaid
stateDiagram-v2
    [*] --> REQUESTED
    REQUESTED --> PENDING: Stripe Refundを一意にcorrelate
    REQUESTED --> SUCCEEDED: 同期的に成功確定
    REQUESTED --> FAILED: 同期的に失敗確定
    REQUESTED --> REVIEW_REQUIRED: Provider結果不明 / correlation不整合
    PENDING --> SUCCEEDED: Provider成功確定
    PENDING --> FAILED: Provider失敗確定
    PENDING --> REVIEW_REQUIRED: 結果不整合
    REVIEW_REQUIRED --> PENDING: 正規Refundを再照合
    REVIEW_REQUIRED --> SUCCEEDED: 成功を安全に確定
    REVIEW_REQUIRED --> FAILED: 失敗を安全に確定
```

`SUCCEEDED` / `FAILED` は金融上のterminal stateであり、Domain entitlement cancellationの成否を理由に別金融stateへ巻き戻さない。Refund StateはPayment-side logical stateであり、`SPEC-030` のOrder Stateを追加・変更しない。

## 38. Refund precondition

通常full refundを開始できるのは少なくとも以下をすべて満たす場合である。

- Order `CONFIRMED`
- Orderへ正規の成功Paymentが一意にcorrelate済み
- 既にfull refundが成功済みでない
- 既存partial refundその他の未解決Refund差分が存在しない
- 同じOrderのRefund Recordが重複していない
- Entry Ticket購入: 対象Ticketに `USED` が存在しない
- Karaoke購入: Karaoke Ticketが `USED` でなく、Reservation取消が通常Domain Rule上可能
- Goods購入: 対象Goods Handoffが `COMPLETED` でない
- Refund後に必要となるDomain cancellationの対象を一意に特定可能
- 外部 / 内部不整合が未解決でない

**PAY-RFD-003:** 使用済みEntry / Karaoke Ticket、完了済みGoods Handoff等、通常取消できないDomain stateを持つOrderは通常full refund operationで自動処理しない。必要ならConsistency Review / Recovery対象とする。

複合Orderでは全Entry Ticketと全Goods Handoffの両方に上記preconditionを適用し、片側だけを検査してfull refundを開始しない。返金額はOrder全体の正規成功Payment全額であり、一方のItem群だけを別Paymentと推測しない。Financial success後も各Domainの取消Ruleを維持し、一部取消未完了は既存のConsistency Reviewで追跡する。

## 39. Refund request sequence

通常Refundは次の順序で処理する。

1. Administrator authorization / current state validation
2. full refundable amountをOrderの正規成功PaymentからServer-side算出
3. Refund Record `REQUESTED` を先に永続化
4. Refund Business Causeに対応するStripe idempotency keyでfull Refundを要求
5. Stripe responseをcorrelateしてRefund IDを保存
6. Provider結果が未完了なら `PENDING`
7. Stripeが成功を権威的に示したら `SUCCEEDED`
8. Financial success後、対象Domainの正規Cancellation operationを別責務として実行
9. Cancellationが安全に成立しない場合、Refund成功を取り消したように見せずConsistency Review Caseへ送る

**PAY-RFD-004:** Stripe Refund要求結果がNetwork failure等で不明な場合、新しいRefundを作らず同じRefund Business Cause / idempotency keyで結果を回復する。

**PAY-RFD-005:** Refund request retryで同一Orderへ二重にfull amountを返金してはならない。

## 40. Refund Webhook

Refund関連Eventはsignature verificationとEvent idempotencyを通常Webhookと同じく適用する。

- `refund.created`: Refund Recordへcorrelateする。システム外起点のRefundなら未知のRefundとしてReview対象化する。
- `refund.updated`: Refundの現在status、provider reference等を同期する。
- `refund.failed`: Refund Recordを `FAILED` とし、Financial Refund未成立として扱う。

3種のどのEventでも、EventのRefund IDがどのRefund Recordにも対応しない場合のWebhook Receiptの結果と、変えないものは `SPEC-150` `REL-WHK-011` に従う（`UCR-150-013`）。

**PAY-RFD-006:** Stripe Eventだけで対象Entitlementを推測して取消しない。Refund Record → Order → Domain EntitlementのServer-side relationを解決する。

## 41. RefundとEntitlement cancellation

Financial RefundとBusiness entitlement cancellationは別Operationである。

### 41.1 Entry Ticket

- Refund `SUCCEEDED` はTicket cancellationを要求するtriggerになり得る。
- Ticket `VALID -> CANCELED` は `SPEC-030` / `SPEC-080` の正規取消Ruleで成立させる。
- `USED` Ticketを通常取消しない。
- Refundだけを理由にEntry sales capacityを回復しない。
- Capacity recoveryはTicket cancellation側のRuleが明示的に許可する場合だけ成立する。

### 41.2 Karaoke

- Refund `SUCCEEDED` はReservation / Karaoke Ticket cancellationを要求するtriggerになり得る。
- Reservation `CONFIRMED -> CANCELED` とKaraoke Ticket取消は `SPEC-030` / `SPEC-090` の正規Ruleで成立させる。
- `USED` Karaoke Ticketを通常取消しない。
- Refundだけを理由にSlotを `AVAILABLE` へ戻さない。
- Slot再販売は `SPEC-090` が定義するReservation cancellation / resale policyに従う。

### 41.3 Goods

- Refund `SUCCEEDED` はGoods Order Item cancellationを要求するtriggerになり得る。
- Goods Order Item `FULFILLABLE -> CANCELED` はHandoff未完了かつ正規取消条件成立時だけ許可する。
- Refundだけを理由にInventoryを復元しない。
- Inventory recoveryはGoods cancellationと未受け渡しを確認したDomain operationだけが行う。

**PAY-RFD-007:** Refund financial successとDomain cancellationの間で不整合が生じた場合、Order `CONFIRMED` とRefund Record `SUCCEEDED` を保持し、Consistency Review Caseとして「返金成功・Domain取消未完了」を追跡する。金融成功を `REVIEW_REQUIRED` や `FAILED` へ巻き戻して整合したように見せてはならない。

# Part IX — Receipt / Payment History

## 42. Stripe Receipt relation

ReceiptはStripeが提供するPayment情報への導線として扱い、Business Database内にカード情報やReceipt全文を複製しない。

論理関係は以下とする。

```text
Order
  -> Payment Binding
  -> Stripe Checkout Session
  -> Stripe Payment / Charge
  -> Stripe Receipt information
```

**PAY-ORD-010:** `FR-TKT-022` / `FR-MYP-010` のReceipt導線はOwner authorizationを通過したOrderに対してのみ提供する。

**PAY-ORD-011:** Receipt URLやStripe Payment identifierをOrder ownershipのAuthorization根拠にしてはならない。

**PAY-ORD-012:** Stripe Receiptが一時取得不能でも、既存 `CONFIRMED` Order / Ticket / Reservation / Goods entitlementを削除・取消しない。

Payment Bindingの成功Payment（PaymentIntent・Charge）とのcorrelation、支払の完了時刻、Receipt URLは、Order `CONFIRMED` と同じtransactionで記録する（`PAY-CFM-015`）。§38 の「Orderへ正規の成功Paymentが一意にcorrelate済み」と、`SPEC-110` `API-ORD-003` の `receipt` は、この記録を使う。

**PAY-ORD-013:** 記録したReceipt URL（Chargeの `receipt_url`）は、Stripeの仕様によりセキュリティ上の理由で30日後に失効し、有効期限を変更・延長できない（Receipt自体は失効しない）。失効したリンクを開くと、Stripeが元の取引に関連付けられたメールアドレスの入力を求め、一致すれば新しいリンクをそのアドレスへ送る。本システムは記録したURLを失効の後も書き換えず（`SPEC-180` §30.1）、`SPEC-110` `API-ORD-003` は、記録したURLを書き換えずに、返すたびに `SPEC-140` `SEC-PAY-017` の照合（`SPEC-180` §30.1 の許可host等）を行い、すべて満たす場合だけ返し、満たさなければ `receipt` を `null` とする（`SPEC-110` §31）。Stripe上で失効したかどうかは判定・表示しない。新しいURLを取得し直す仕組み（Stripeからの再取得など）は設けない（`SPEC-050` §23 が本書に委ねるURL寿命。Stripeの文書 docs.stripe.com/receipts の「期限切れの領収書 URL」、2026-12-27 確認）。

# Part X — Authentication / Authorization

## 43. Purchase authorization

**PAY-AZ-001:** Purchase開始ごとに `AR-SES-*`, `AR-ID-*`, `AR-AZ-012` を適用し、検証済みIdentity → Business ProfileをCustomerとする。

**PAY-AZ-002:** Authentication Serviceが安全にIdentityを検証できない場合、新規Order、Checkout、cancel、Owner限定status readを未検証Actorへ成立させない。

**PAY-AZ-003:** Auth障害を理由に既存 `CONFIRMED` Order、Payment Binding、Ticket、Reservation、Goods entitlementを削除・Owner変更しない。

## 44. Owner read / Purchase Status

**PAY-AZ-004:** Purchase Status / Mypage Order参照は `AR-OWN-001〜007` に従い、verified Business Profile = Order CustomerをServer-sideで確認する。

**PAY-AZ-005:** Order ID、Checkout Session ID、Receipt identifier、URLを知っていることだけでOrder ownershipを成立させない。

## 45. Administrator payment read

AdministratorがOrder / Payment状態を運用確認するには:

- verified Identity
- active `ADMINISTRATOR`
- `orders.manage.read`

を要求する。

**PAY-AZ-006:** `orders.manage.read` はOrder / Payment / Stripe correlation / Refund statusの必要な運用参照を許可するが、RefundやRecovery mutationを自動的には許可しない。

**PAY-AZ-007:** Payment / Order管理UIの表示可否だけでAdministrator authorizationを成立させない。Hono APIがRequestごとにRole / Capabilityを再評価する。

# Part XI — Failure / Recovery Boundary

## 46. Consistency Failure分類

| Failure | Payment側の安全な結果 |
|---|---|
| Stripe API一時障害 | current Order保持。同一Business Cause retry |
| Checkout生成結果不明 | 同一Checkout Attempt / idempotency keyで回復。別Sessionを作らない |
| Webhook受信不能 | Stripe retry /後続reconciliationを許容。既存stateを推測変更しない |
| Webhook署名failure | Eventを無効入力として拒否。Business state変更なし |
| Payment successだがBusiness transaction failure | `AWAITING_PAYMENT -> REVIEW_REQUIRED` が可能なら遷移。Terminal OrderならConsistency Review Case |
| Payment failureだが内部state未反映 | authority再照合後、許可遷移だけ適用 |
| OrderとStripe correlation不整合 | 自動確定しない。Review対象 |
| Allocation / HoldとPayment result不整合 | Entitlementを捏造しない。Review対象 |
| Refund結果不明 | 同じRefund Business Causeを回復。二重Refund禁止 |
| Auth Service一時障害 | 新しい認証必須operationをFail Closed。既存確定Data保持 |

## 47. `REVIEW_REQUIRED` の使用境界

**PAY-REC-001:** Orderが `PREPARED` / `AWAITING_PAYMENT` であり、外部結果と内部状態を安全に自動確定できない場合、`SPEC-030` の許可遷移に従い `REVIEW_REQUIRED` を使用する。

**PAY-REC-002:** `CONFIRMED` / `PAYMENT_FAILED` / `CANCELED` / `EXPIRED` のTerminal Orderへ矛盾Eventが到着した場合、Order Stateを禁止遷移で変更せずConsistency Review Caseを作成する。

**PAY-REC-003:** `REVIEW_REQUIRED` / Consistency Review Caseを利用者へ通常成功として表示しない。

**PAY-REC-004:** Recoveryで既存の正規Payment / Entitlement / Allocationを削除して整合したように見せてはならない。

具体的な再試行回数、Backoff、reconciliation job、operator手順、Case解消Runbookは `SPEC-150` がCanonical Ownerである。

# Part XII — Payment Security Boundary

## 48. Secrets / Card data

**PAY-SEC-001:** Stripe Secret Key、Webhook signing secretその他Server-only Stripe credentialをClientへ露出してはならない。

**PAY-SEC-002:** Stripe Secretを使用するCheckout作成、Payment照合、RefundはHono API側のServer environmentで行う。

**PAY-SEC-003:** Card number、CVCその他機微なcard dataをBusiness Databaseへ保存しない。カード入力はStripe Checkoutへ委譲する。

## 49. Untrusted Client input

**PAY-SEC-004:** Clientから送られるprice、amount、currency、owner、role、payment result、inventory、slot availability、Checkout success flagをPayment Authorityとして使用しない。

**PAY-SEC-005:** Checkout Session IDはPayment correlation識別子であってAuthorization credentialではない。

**PAY-SEC-006:** Browser redirect / query parameter / frontend local stateをPayment confirmationの権威入力にしない。

**PAY-SEC-007:** Error responseで他者Order、Stripe Secret、Webhook secret、他者Payment identifier、内部recovery detailを不必要に開示しない。

CSRF / CORS / CSP / rate limit / secret rotation / key management等の詳細は `SPEC-140`、環境変数配置は `SPEC-180` がCanonical Ownerである。

# Part XIII — Downstream Canonical Owner Boundary

## 50. SPEC-070が定義しない事項

| 項目 | Canonical Owner |
|---|---|
| Authentication / Ownership / Role / Permission Matrix | `SPEC-060` |
| Page / Route / UI wording | `SPEC-050` |
| Entry Ticket / QR / Check-in / Ticket取消詳細 | `SPEC-080` |
| Karaoke Hold具体時間 / Slot / Reservation / resale詳細 | `SPEC-090` |
| DB Table / Column / Unique Constraint / Transaction SQL / Index | `SPEC-100` |
| API Endpoint / Request / Response / HTTP Status | `SPEC-110` |
| Email Template / delivery | `SPEC-120` |
| Admin / Staff個別画面・操作導線 | `SPEC-130` |
| Security Control全般 | `SPEC-140` |
| Recovery Runbook / retry回数 / reconciliation operation | `SPEC-150` |
| Audit Event schema / metrics / logs | `SPEC-160` |
| Integration / E2E test case詳細 | `SPEC-170` |
| Stripe API version pin / environment deployment | `SPEC-180` |
| System-wide acceptance | `SPEC-200` |

# Part XIV — Traceability

## 51. Order / Payment Rule Traceability

| Payment Rule | 主な上流Trace |
|---|---|
| `PAY-ORD-001〜002` | `BR-ORD-008`, Order State Machine, `UF-XFN-001`, `DI-030-002`, `DI-030-012`, `INV-010-02`, `INV-010-10` |
| `PAY-ORD-003〜008` | `FR-TKT-004〜008`, `FR-KRK-013〜014`, `FR-GDS-005〜007`, `FR-XFN-003`, `FR-XFN-016〜017`, `BR-SAL-001〜002`, `BR-ORD-002〜003`, `BR-ORD-011〜012`, `AR-ID-*`, `AR-AZ-012`, `DI-030-010〜011`, `INV-010-08〜09` |
| `PAY-CHK-001〜013` | `FR-TKT-007〜010`, `FR-KRK-010〜016`, `FR-GDS-007〜008`, `FR-XFN-009`, `FR-XFN-026〜027`, `BR-ORD-001`, `BR-ORD-009`, `BR-TKT-002〜004`, `BR-KRK-003〜007`, `BR-GDS-002〜003`, `UF-TKT-001`, `UF-KRK-002`, `UF-GDS-001`, `UF-XFN-004`, `DI-030-001`, `DI-030-004〜006`, `DI-030-012`, `INV-010-01`, `INV-010-04`, `INV-010-10` |
| `PAY-BRW-001〜003` | `FR-TKT-011`, `FR-TKT-017〜018`, `FR-KRK-017`, `FR-KRK-027`, `FR-GDS-009`, `FR-XFN-010`, `FR-XFN-028〜029`, `BR-ORD-004〜005`, `UF-XFN-001`, `PG-XFN-001`, `PG-MYP-003〜004`, `AR-OWN-*`, `INV-010-02`, `INV-010-07` |
| `PAY-WHK-001〜017` | `FR-TKT-012〜013`, `FR-KRK-017`, `FR-KRK-020`, `FR-GDS-009〜010`, `FR-XFN-010〜013`, `FR-XFN-020〜021`, `BR-ORD-005〜010`, `UF-XFN-001`, `UF-XFN-003〜004`, `DI-030-002`, `DI-030-009`, `DI-030-012`, `INV-010-02`, `INV-010-07`, `INV-010-10` |
| `PAY-CFM-001〜005` | `BR-ORD-005〜007`, `DI-030-002〜003`, `DI-030-009`, `DI-030-012`, `INV-010-02〜03`, `INV-010-07`, `INV-010-10` |
| `PAY-CFM-006〜007` | `FR-TKT-014〜016`, `FR-TKT-025〜026`, `BR-TKT-003〜007`, `UF-TKT-001`, `PG-TKT-001`, `DI-030-003〜004`, `DI-030-009`, `INV-010-03`, `INV-010-07` |
| `PAY-CFM-008〜009` | `FR-KRK-017〜023`, `BR-KRK-004〜009`, `BR-KRK-013〜020`, `UF-KRK-002`, `PG-KRK-003`, `DI-030-003`, `DI-030-005`, `DI-030-009`, `INV-010-03〜04`, `INV-010-07` |
| `PAY-CFM-010〜011` | `FR-GDS-009〜017`, `BR-GDS-003〜007`, `UF-GDS-001`, `PG-GDS-002`, `DI-030-006`, `DI-030-009`, `INV-010-07`, `INV-010-10` |
| `PAY-CFM-015` | `FR-TKT-022`, `FR-MYP-010`, `INV-010-02`, `INV-010-07`, `INV-010-10` |
| `PAY-ORD-013` | `FR-TKT-022`, `FR-MYP-010` |
| `PAY-CFM-012〜014` | `FR-CRT-007〜010`, `BR-ORD-013〜018`, `UF-CRT-001`, `PG-CRT-001`, `DI-030-009`, `DI-030-013`, `INV-010-07`, `INV-010-10` |
| `PAY-FLR-001〜008` | `BR-ORD-008〜010`, `BR-TKT-002〜003`, `BR-KRK-006〜007`, `BR-GDS-006`, `UF-TKT-001`, `UF-KRK-002`, `UF-GDS-001`, `UF-XFN-001`, `UF-XFN-003〜004`, `FR-XFN-027〜029`, `INV-010-01`, `INV-010-04`, `INV-010-07`, `INV-010-10` |
| `PAY-IDM-001〜009` | `FR-TKT-013〜015`, `FR-KRK-020〜023`, `FR-GDS-010〜011`, `FR-XFN-012〜014`, `BR-SAL-007`, `BR-ORD-006`, `BR-TKT-006`, `BR-KRK-014`, `BR-KRK-020`, `BR-GDS-003`, `DI-030-002〜006`, `DI-030-012`, `INV-010-02〜04`, `INV-010-10` |
| `PAY-RFD-001〜007` | `FR-TKT-024`, `FR-MYP-007〜010`, `FR-ADM-002〜006`, `FR-ADM-020〜021`, `BR-TKT-010〜011`, `BR-KRK-017〜018`, `BR-GDS-007`, `BR-ORD-011`, `DI-030-009`, `DI-030-012`, `INV-010-01`, `INV-010-07`, `INV-010-10`, `AR-ROLE-002〜005`, `AR-ROLE-014` |
| `PAY-REC-001〜004` | `FR-ADM-021`, `FR-XFN-020〜021`, `FR-XFN-024`, `BR-ORD-010`, `UF-XFN-003〜004`, `DI-030-001〜002`, `DI-030-009`, `DI-030-012`, `INV-010-01〜02`, `INV-010-07`, `INV-010-10` |
| `PAY-AZ-001〜007` | `FR-MYP-007〜010`, `FR-ADM-002〜006`, `FR-XFN-001〜004`, `FR-XFN-017`, `AR-SES-*`, `AR-ID-*`, `AR-OWN-*`, `AR-AZ-007`, `AR-AZ-012`, `AR-ROLE-*`, `AR-FAIL-*`, `INV-010-08` |
| `PAY-SEC-001〜007` | `FR-XFN-008`, `FR-XFN-011`, `FR-XFN-016〜017`, `FR-XFN-033`, `AR-AZ-008〜011`, `AR-FAIL-006`, `INV-010-08〜09` |

## 52. Functional Requirement coverage summary

本書は少なくとも以下をPayment側から具体化する。

- `FR-TKT-001〜026`: Purchase開始、Order persistence、Checkout、Webhook、Payment confirmation、Ticket発行境界、capacity、Receipt、取消 / Refund境界
- Payment / Orderに関係する `FR-KRK-007〜027`: Hold、Order、Checkout、Payment confirmation、Slot / Reservation / Ticket確定、failure / expiry
- Payment / Orderに関係する `FR-GDS-003〜017`: Order、Checkout、Inventory Allocation、fulfillment、failure / Refund境界
- `FR-MYP-007〜010`: Order state / detail / Receipt ownership-safe read
- `FR-ADM-002〜006`, `FR-ADM-020〜021`: Order / Payment運用参照、Invariant遵守、Review追跡
- `FR-XFN-008〜013`, `FR-XFN-016`, `FR-XFN-020〜021`, `FR-XFN-026〜029`: Payment共通Invariant

## 53. Page / Flow / Authorization trace summary

| 上流ID | SPEC-070での利用 |
|---|---|
| `UF-TKT-*` | Entry購入開始、Checkout failure、Pending、Payment failure、New Business Attempt |
| `UF-KRK-002` | Karaoke Hold + Payment + Reservation confirmation |
| `UF-GDS-001` | Goods Allocation + Payment + fulfillment |
| `UF-XFN-001` | Browser Return / Pending status |
| `UF-XFN-003` | `REVIEW_REQUIRED` / Consistency Review |
| `UF-XFN-004` | Stripe / Auth等の一時障害 |
| `PG-TKT-001` | Entry Purchase entry pointのPage traceのみ。Route再定義なし |
| `PG-KRK-003` | Karaoke purchase entry pointのPage traceのみ |
| `PG-GDS-002` | Goods purchase entry pointのPage traceのみ |
| `PG-XFN-001` | Purchase Status / Browser Return表示境界 |
| `PG-MYP-003〜004` | Order / Purchase history関連のPage trace。Page仕様変更なし |
| `AR-SES-*`, `AR-ID-*`, `AR-OWN-*` | Purchase / status / receiptのIdentity / Ownership |
| `AR-AZ-012` | Order CustomerのServer-side決定 |
| `AR-ROLE-*` | Administrator payment read / refund特権のRole boundary |

# Part XV — Acceptance Criteria

## 54. Acceptance Criteria

本仕様は、少なくとも以下を満たす実装を要求する。

1. Entry / Karaoke / Goodsの全購入でStripe Checkout前に `PREPARED` Orderが存在する。
2. Order CustomerはRequestごとに検証したIdentityから解決したBusiness Profileである。
3. Order PurposeはServer-sideが決定し、4値のいずれかであり、作成後不変である。
4. Payment amount / currencyはOrder Item SnapshotからServer-sideで決まり、Client priceを信用しない。
5. Checkout Session作成に失敗してもOrderを削除しない。
6. Checkout生成結果不明時に別Sessionを無条件生成せず、同一Attempt / idempotency keyで回復する。
7. 1 Orderに同時にActive Checkoutを複数持たせない。
8. Browser success returnだけでOrderを `CONFIRMED` にしない。
9. `PG-XFN-001` のreload / revisitは同一Orderを参照し、新Orderを作らない。
10. Stripe Webhookは署名検証済みEventだけを処理する。
11. Stripe Event ID重複とBusiness Cause重複の両方に冪等性がある。
12. Event順序に依存せず、遅延EventでTerminal Orderを不正遷移させない。
13. Payment success時にamount / currency / Session correlationをServer-sideで再検証する。
14. 同一PaymentからOrderを二重確定しない。
15. Entry Ticket / Karaoke Reservation / Karaoke Ticket / Goods Inventory effectを重複生成しない。
16. Order `CONFIRMED` とPurpose必須Domain effectが一貫して成立する。複合Orderでは、Entry TicketとGoodsの両方のDomain effectが全て成立するか、いずれも通常確定として成立しない。
17. Payment failure / cancel / expiry時に対応Allocation / Holdを上流Ruleに従って解放する。
18. Terminal failure後の再購入は新Orderであり、同じOrderを `PREPARED` へ戻さない。
19. `AWAITING_PAYMENT` status readで新Orderを作らない。
20. Karaoke Hold期限切れ等の遅延Paymentを無条件にReservationへ変換しない。
21. 外部成功・内部反映failureを `REVIEW_REQUIRED` / Consistency Review Caseで追跡できる。
22. Stripe / Auth障害で既存確定Order / Entitlementを削除しない。
23. RefundはOrder Stateを支払前へ巻き戻さない。
24. 通常Refundはfull refundのみで、partial refundを自動Domain cancellationへ解釈しない。
25. Refundだけを根拠にEntry capacity、Karaoke Slot、Goods Inventoryを自動回復しない。
26. 使用済みTicket / 完了Handoffを通常Refund + automatic cancellationで破壊しない。
27. Refund request retryで二重Refundを作らない。
28. Receipt導線はOrder ownershipを確認して提供する。
29. Administrator payment readは `ADMINISTRATOR` + `orders.manage.read` をServer-sideで要求する。
30. Refund mutationは `recovery.exception.execute` と本仕様のpreconditionを要求する。
31. Stripe Secret / Webhook Secret / card dataをClientまたはBusiness Databaseへ不適切に露出・保存しない。
32. API Endpoint / HTTP Status / DB物理設計 / Page / Admin画面 / Recovery Runbook / Audit schemaを下流Canonical Ownerから奪っていない。
33. `FR-*`, `BR-*`, `DI-030-*`, `UF-*`, `PG-*`, `AR-*`, `INV-010-*` へ追跡可能である。
34. 署名検証の成功の後に、JSONとして読めない、provider eventの形を満たさない、`livemode` が当該環境のStripe modeと一致しない、トップレベルの `account` が欠落・nullのいずれでもないEventは、Webhook Receiptを作らずに拒否し、`REVIEW_REQUIRED`・Consistency Review Caseにしない。

## 55. 上流仕様変更要求

本書が起票した上流仕様変更要求は次の3件である。`UCR-070-001`・`UCR-070-002` はプロジェクト所有者の決定（2026-12-04）により v2.2.0 で、`UCR-070-003` はプロジェクト所有者の決定（2026-12-13）により v2.5.0 で本文へ反映した。

### UCR-070-001

- **Status:** `INCORPORATED`（`SPEC-070 v2.2.0`、`SPEC-110 v2.20.0`、`SPEC-090 v1.2.0`、`SPEC-100 v2.9.0`、`SPEC-150 v2.7.0`、`SPEC-170 v2.13.0`。プロジェクト所有者の決定、2026-12-04。`SPEC-000` §8）。Pull Request #137 のレビューを受けて、期限内の支払を確定する規則（§23の2、`PAY-CFM-009`、`SPEC-090` §14.4・§23、`SPEC-150` `REL-PAY-012`）と、失効・解放の条件（`PAY-FLR-003`、§25の表、`SPEC-150` `REL-PAY-008`）を、同じ期限（Sessionの `expires_at`）に合わせた。§4のPayment Deadlineの定義と `SPEC-090` §12.2 の支払可能時間の記述も同じ期限に合わせた。続くレビューを受けて、起点から60秒を過ぎた後の同じkeyの再送がminimum expiry制約で拒否される場合を §11 に書き、その拒否を非作成の確定に使わず、Attemptを `UNKNOWN` のまま照合を続ける手順を `SPEC-150` §21.2 に定めた。さらに、期限内の支払の判定を時刻の比較ではなくStripe上のSessionの状態（支払済みで完了）で行うよう `PAY-CHK-007`・`PAY-CFM-009` と `SPEC-090` §10.4・§14.4 を改めた（失効の直前に受け付けられ、処理の後に `expires_at` を越えて成功した支払が通常確定と `REVIEW_REQUIRED` の両方に当たらないようにするため）。続くレビューを受けて、`expires_at`（DBの時刻から求める）とPayment Deadline（Stripeの時刻から求める）の時計のずれに上限がないため、Karaokeでは `expires_at <= hold_expires_at` をActive化の条件として直接確かめるよう `SPEC-090` §12.3、`SPEC-100` §32、`SPEC-110` §28・§29 手順9 に加えた。さらに続くレビューで、値の比較は時計がずれた場合の実際の経過順序を保証しないと指摘されたため、プロジェクト所有者の決定（2026-12-06）により、KaraokeのHold期限の判定を時刻の比較ではなく、期限内の支払と確定の時点でのHold / Slotの保持で行い、安全性はStripeで失効を確かめるまでHoldを `EXPIRED` にせずSlotを再販売しない既存の規則（`PAY-FLR-003`、`SPEC-150` `REL-PAY-008`、`SPEC-090` §23）に置く形に改めた（`SPEC-090` §10.4・§12.3・§23。続くレビューを受けて、プロジェクト所有者の決定（2026-12-07）により、上流の `SPEC-030` `BR-KRK-007` と `SPEC-090` `KRK-REC-001` もこの判定に合わせた。`SPEC-030` `UCR-030-004`）。同じく `expires_at <= usage_end` も値の比較で時計のずれを含めないため、プロジェクト所有者の決定（2026-12-06）により、Payment Bindingのtransactionで `created >= 現在時刻 - 5分`（Stripeの時計の遅れの検証）と `expires_at <= usage_end - 5分` を求める形に改めた（`SPEC-090` §12.3、`SPEC-100` §32、`SPEC-110` §28・§29 手順9）。続くレビューを受けて、両方の時計が時刻同期されていることを `SPEC-090` §12.3 の前提として明記し、さらに、bindの時点の遅れが上限の5分に近いと5分の余裕を使い切り、bindの後のずれの変化に余裕が残らないと指摘されたため、プロジェクト所有者の決定（2026-12-06）により、`expires_at <= usage_end - 10分`（5分はbindの時点の遅れ、5分はbindの後の遅れの増加の分）に改め、前提を「bindの後の遅れの増加は5分未満」とした。続くレビューを受けて、検証に使うDBの時刻を読んだ後、bindまでにロックの待機やprocessの停止があっても保証が崩れないよう、前提の区間を「Sessionの作成から失効まで」に改めた（`SPEC-090` §12.3。条件・余裕は変えていない）。続くレビューを受けて、Payment Deadlineと時計のずれの確認に使うDBの現在時刻を、transactionの開始時刻ではなく、lockの取得の後、状態遷移の直前に読む値とした（§11、`SPEC-110` §29 手順9）。さらに続くレビューを受けて、プロジェクト所有者の決定（2026-12-06）により、commitの後、URLを返す直前にもPayment Deadlineを過ぎていないことを確かめ、過ぎていれば、または既存のActive CheckoutのPayment Deadlineを過ぎていれば、URLを返さず既存の `409 STATE_CONFLICT` とした（`SPEC-110` §29 手順3・12。失効と解放は `SPEC-150` §42 の照合に任せる）
- 対象: `SPEC-070`（§11、`PAY-CHK-007`、§23、`PAY-CFM-009`、§25、`PAY-FLR-003`）、`SPEC-110`（§28 KaraokeのPayment eligibility、§29 手順9）、`SPEC-090`（§9.2、§12.3、§12.4、§14.4、§23、§45）、`SPEC-100`（§32）、`SPEC-150`（`REL-PAY-008`、`REL-PAY-012`）
- 改訂前の仕様: Stripe Checkout Sessionの `expires_at` は作成成功時点から30分後に設定し、Payment Deadlineも同じ時刻とする。`SPEC-110` §29 手順9は「Session created instant + 30分deadline」を再検証するとしていたが、許すずれを定めていなかった。
- 要求する変更（決定）: Stripeへ送る `expires_at` は、Checkout Attemptの `provider_request_started_at`（秒未満切捨て）に30分と余裕60秒を足した値とし、同じAttemptの再送・照合でも同じ値を使う。Payment Deadlineは引き続きStripeのSession作成時刻（`created`）+ 30分とする（`SPEC-100` §21 のgenerated columnを変えない）。Payment Bindingを保存するtransaction（`SPEC-110` §29 のtransaction B）は、`expires_at` が送った値と一致すること、`created` + 30分が `expires_at` 以下であること、Payment DeadlineがDBの現在時刻より後であることを確かめる。Payment Deadlineの後でもStripeの `expires_at` より前にStripeが受け付けた支払は期限内として扱い、確定の規則もこの期限で判定する。Payment Deadlineの後も、Sessionから今後支払が成立しないこと（失効済み、または失効の操作の確認）を確かめるまでOrderを `EXPIRED` にせず、資源を解放しない。Karaokeでは、Stripeの失効が `usage_end` を越えないよう、送る `expires_at <= usage_end` もActive化の条件とする（`SPEC-090` `KRK-PAY-003`。Karaokeの扱いもプロジェクト所有者の決定）。
- 理由: 作成時刻はStripe側で決まり、同じidempotency keyの再送ではparamsを変えられないため、作成 + 30分ちょうどを事前に指定できない。30分を下回る `expires_at` はStripeが拒否しうる（PR-L1-3a のStripe test modeでの確認で、作成の29分後の受理は揺れ、31分後は受理された）。余裕60秒は、同じkeyの再送の全体30秒（`SPEC-150` §21.1）、最後の呼出しのdeadline 10秒、Stripeとの時計のずれ20秒の合計である。
- 検討した別案: (1) 送る `expires_at` は同じとし、`checkout_session_created_at` に `expires_at` − 30分を入れてPayment DeadlineをStripeの失効と一致させる案。列の意味（Stripeの作成時刻）を `SPEC-100` §21 で変える必要があるため採らなかった。(2) `payment_deadline_at` をgenerated columnでなくし、Stripeの `expires_at` を保存する案。schemaの変更になるため採らなかった。
- 変更しない場合の影響: transaction Bの再検証の許容範囲が決まらず、実装ごとに別の値を推測する。同じkeyの再送・照合でparamsを再現できず、Stripeが `idempotency_error` を返す。
- 影響を受ける可能性がある仕様書: `SPEC-100`（§20・§21 の列・generated columnの式は変えない。§32 にKaraokeの `expires_at <= slot.usage_end` を加えた。同じ変更で改めた）、`SPEC-110`（§29 手順9。同じ変更で改めた）、`SPEC-150`（§42 の `AWAITING_PAYMENT` の閾値Payment Deadline + 5分は余裕60秒より十分長く、時計が一致していれば失効の照合はStripeの失効の後に走る。Stripeの時計がDBより遅れているなどで照合がSessionの失効より前に走る場合に備え、`REL-PAY-008` にSessionの失効前は支払成功の可能性を否定できないことを、`REL-PAY-012` に期限内の判定を加えた。同じ変更で改めた）、`SPEC-090`（§12.2 の `payment_deadline <= hold_expires_at - 5分` は変えない（Stripeの失効の遅れは時計が一致していれば最大で約60秒だが、時計のずれの分だけ大きくなりうるため、Holdの期限の判定は後のレビューで §10.4 の期限内の支払とHold / Slotの保持に改めた）。§12.3 の `payment_deadline <= usage_end` だけではStripeが `usage_end` の後も支払を受け付けうるので、`expires_at <= usage_end` を加えた。同じ変更で改めた）、`SPEC-170`（§32 のTest。同じ変更で改めた）。
- **本書側反映:** §4のPayment Deadline、§11、`PAY-CHK-007`、§23の2、`PAY-CFM-009`、§25の表、`PAY-FLR-003`。
- **残作業:** 実装（送る `expires_at` の計算、transaction Bの確認）はPR-L1-3a・3b・3cで行う。

### UCR-070-002

- **Status:** `INCORPORATED`（`SPEC-070 v2.2.0`、`SPEC-170 v2.13.0`。プロジェクト所有者の決定、2026-12-04。`SPEC-000` §8）
- 対象: `SPEC-070`（§12 `PAY-CHK-010`）
- 改訂前の仕様: 同一AttemptのStripe結果が「Sessionは作成されていない / 再利用不能」と安全に確定でき、Orderが `PREPARED`、Allocation / Holdが有効、販売Rule再評価も成立する場合だけ、新しいCheckout Attemptを同一Orderへ作成してよい。「販売Rule再評価」が何を評価するかは定めていなかった。
- 要求する変更（決定）: 「販売Rule再評価」は、当該Orderの各Order Itemの販売対象（Entry Ticket Offering、Goods）について、新しいCheckout Attemptを作るtransactionの判定時刻における販売期間（half-open）と販売制御（Sale Controlが `ENABLED`）だけを評価する。capacity・在庫・Purchase Limitは評価しない。不成立なら新しいAttemptを作らず、Orderは `PREPARED` のままとする。Order Item Snapshotの価格・数量・通貨は変えない。
- 理由: 評価の範囲が決まらないと、実装ごとに判定が異なる。capacity・在庫・Purchase Limitを評価すると、当該Order自身の確保を数え込んで誤って不成立になるか、自分の確保分を差し引く別の計算が要る（`BR-SAL-007`）。販売停止・販売終了の後に新しい支払画面を作らないことは、販売期間と販売制御で足りる。
- 検討した別案: (1) 購入開始と同じ全判定（販売期間・販売制御・capacity・在庫・Purchase Limit）を行う案。当該Orderの確保を二重に数えるため採らなかった。(2) 新しいAttemptを作らない案。`PAY-CHK-010` と §13 が許すCheckoutの再試行ができなくなるため採らなかった。
- 変更しない場合の影響: 新しいAttemptを作る実装（PR-L1-3b、3d）が評価の範囲を推測し、`FAILED` の後の再試行の可否が実装ごとに変わる。
- 影響を受ける可能性がある仕様書: `SPEC-030`（`BR-SAL-003`・`BR-SAL-004`・`BR-SAL-007` を参照するだけ。変更不要）、`SPEC-110`（§29 手順4。本書を参照する。変更不要）、`SPEC-150`（§21.2 の新しいAttemptの許可は `PAY-CHK-010` を参照する。変更不要）、`SPEC-170`（§32 のTest。同じ変更で改めた）。
- **本書側反映:** `PAY-CHK-010`。
- **残作業:** 実装はPR-L1-3bで行う。

### UCR-070-003

- **Status:** `INCORPORATED`（`SPEC-070 v2.5.0`、`SPEC-110 v2.23.0`、`SPEC-140 v2.9.0`、`SPEC-160 v2.12.0`、`SPEC-180 v2.11.0`、`SPEC-170 v2.16.0`。プロジェクト所有者の決定、2026-12-13。`SPEC-000` §8）
- 対象: `SPEC-070`（§8、§17.1 手順3、§19 の2、`PAY-WHK-015`）、`SPEC-110`（§32 手順5）、`SPEC-160`（`OBS-SEC-012`）、`SPEC-140`（`SEC-PAY-011`・`SEC-PAY-012`）、`SPEC-180`（§30）
- 改訂前の仕様: §17.1 手順3は「environment / accountを検証」し、§19 の2は「Event environment / accountが当該システム環境のStripe設定と一致」を求める。しかし期待するStripe accountを表す設定はどの仕様にもなく、Eventの `account` を何と照合するかが決まっていなかった。Pull Request #157 のレビューで、(a) 形の不正な `account` がnullと区別されない、(b) 設定済みのaccountと照合していない、と指摘された。
- 要求する変更（決定）: 本システムはStripe Connectを使わず、各環境のWebhook endpointを自アカウントのEventを受ける設定にする。トップレベルの `account` が欠落・nullのいずれでもないEventは、`UCR-140-005` の署名検証の成功の後の拒否と同じく `400 WEBHOOK_SIGNATURE_INVALID` とし、Webhook Receiptを作らずBusiness Databaseを読み書きしない。自アカウントであることは環境ごとのendpointの秘密による署名検証で保証する。`stripe_account_id` には値を入れない。
- 理由: 照合する期待値のない検証は実装できない。Connectを使わない構成では、自アカウントのEventに別のaccountを示す値が付く理由がなく、付いたEventを拒否すれば (a)(b) の両方が閉じる。期待するaccountの設定を足さずに済む。
- Stripeの文書の確認（2026-12-12、docs.stripe.com の Event object、Connect webhooks（Accounts v1）、Webhooks）: Eventの `account` はnullableな文字列で、Eventを発生させたconnected accountと説明されている。Connectのwebhookの文書は、connected accountの各Eventに最上位の `account` が含まれるとし、endpointの作成時に `connect` パラメータで自アカウント（false）かconnected account（true）を選ぶとしている。**未確認の前提:** 自アカウントのEventで `account` がnullか欠落か。自アカウントのendpointに `account` 付きのEventが届かないこと（Accounts v2 では、connected account由来のv2 Eventが自アカウントのscopeを使うとの注記があり、その場合の `account` の有無は確かめていない）。値の接頭辞。本書の規則は、これらの前提を断定せず、本システムの構成として定める。自アカウントのEventに `account` が付かないことは、`SPEC-170` §18 のProvider Contract Smokeで確かめる。
- 検討した別案: (1) `account` を照合せず保存する案。新しい拒否の条件がなく前提に依存しないが、(b) が閉じないため採らなかった。(2) `STRIPE_ACCOUNT_ID` を `SPEC-180` に足し、`account` があるときは一致を必須にする案。前提に依存しにくいが、Connectを使わない本システムでは使い道がなく、環境ごとの外部事実の設定が増えるため採らなかった（前提が崩れた場合の切替先とする）。
- 変更しない場合の影響: §17.1 手順3を満たしたかを判断できず、Webhookの受信の実装（PR-L1-4a）がaccountの扱いを推測で決める。
- 影響を受ける可能性がある仕様書: SPEC-110、SPEC-160、SPEC-170、SPEC-140、SPEC-180（いずれも変更した）。SPEC-100（`stripe_account_id` の列は変えない。値が入らないが、列の削除は本UCRで扱わない。変更不要）。
- **本書側反映:** §8、§17.1 手順3、§19 の2、`PAY-WHK-015`、§54 項目34。
- **残作業:** 実装（verifierの `account` の扱い）とそのTestは PR-L1-4a で行う。G9のProvider Contract Smokeでの確認は、Stripeのtest credentialが使える環境で行う。

### UCR-070-004

- **Status:** `INCORPORATED`（`SPEC-070 v2.7.0`、`SPEC-100 v2.15.0`、`SPEC-110 v2.35.0`、`SPEC-150 v3.2.0`、`SPEC-170 v2.22.0`。プロジェクト所有者の決定、2026-12-26。`SPEC-000` §8）
- 対象: `SPEC-070`（§21 `PAY-CFM-015`、§42 `PAY-ORD-013`、§51）、`SPEC-100`（§21 `DB-PAY-008`）、`SPEC-110`（§32 手順13・15、§32.1、`API-ADM-REC-004`）、`SPEC-150`（§23 `REL-PAY-017` の `PAYMENT_REFERENCE_CONFLICT`）、`SPEC-170`（§32）
- 改訂前の仕様: `SPEC-100` §21 はPayment Bindingに `stripe_payment_intent_id`・`stripe_charge_id`・`payment_completed_at`・`stripe_receipt_url` の列を持ち、`DB-PAY-002` はPaymentIntent・Chargeを複数のOrderへbindしないと定めるが、どのtransactionが、どの値を書くかを定めていなかった。一方で、§38 の返金の前提は「Orderへ正規の成功Paymentが一意にcorrelate済み」を求め、`SPEC-110` `API-ORD-003` の `receipt` は `payment_completed_at` とReceipt URLがあるPayment Bindingを前提としていた。
- 要求する変更（決定）: (1) 4つの列は、Business Confirmation transactionがOrderを `CONFIRMED` にするのと同じtransactionで、確定の根拠のPayment Bindingに書く（`PAY-CFM-015`、`DB-PAY-008`）。Bindingの作成では `NULL` とする。(2) 値は、確定を呼ぶ経路（Webhook、照合、`API-ADM-REC-004`）が確定の前にStripeからserver-to-serverで取り直した値とする。`stripe_payment_intent_id` はCheckout Sessionの `payment_intent`、`stripe_charge_id` はそのPaymentIntentの `latest_charge`（PaymentIntentとそのChargeの `status` がともに `succeeded`）、`payment_completed_at` はそのChargeの `created`、`stripe_receipt_url` はそのChargeの `receipt_url`（`null` なら `NULL`）とする。Checkout Sessionの取得で `payment_intent.latest_charge` を展開すれば、`SPEC-110` §32 手順13の取得のほかにStripeを呼ばない。(3) PaymentIntent・Chargeが得られない、または `succeeded` でない場合は確定へ進めない（一時失敗）。(4) 既に別の値がある場合と、別のPayment Bindingが同じ値を持つ場合は、確定せず `SPEC-150` `REL-PAY-017` の `PAYMENT_REFERENCE_CONFLICT` とする。(5) 既に `CONFIRMED` のOrderの再試行では書き直さない。
- 理由: 確定と別のtransactionで書くと、`CONFIRMED` なのに成功Paymentとのcorrelationがない期間ができ、processの停止で欠けたまま残る。補うには新しい照合が要り、その間は返金の前提とReceiptの表示が成り立たない。同じtransactionで書けば、`DB-PAY-002` の確認も確定の前にOrderのlockの下で行える。`payment_completed_at` は、Stripeが支払の完了時刻の専用の項目を持たないため（Checkout Sessionは `created`・`expires_at`、PaymentIntentは `created`・`canceled_at` だけ）、成功したChargeの作成時刻とする。経路（Webhook・照合・管理者の復旧）によらず同じ値になり、Eventの `created` のように照合の経路で得られない値に依存しない。確定の時刻はOrderの `confirmed_at` が持つ。
- Stripeの文書の確認（2026-12-26、docs.stripe.com の Checkout Session object、PaymentIntent object、Charge object、Expanding responses）: Checkout Sessionの `payment_intent` はnullableでexpand可能、PaymentIntentの `latest_charge` はnullable（確認が試行されるまで `null`）でexpand可能、Chargeの `receipt_url` はnullable、`created` はobjectの作成時刻、`status` は `succeeded`・`pending`・`failed`。expandは4段まで再帰的に指定できる。Sessionが `complete`・`paid` のときに `payment_intent` が必ずあるとは書かれていないため、(3) で取り直せない場合を扱う。
- 検討した別案: (1) 確定の後の別のtransaction（Webhookの後処理、または新しい照合）で書く案。上の理由で採らなかった。(2) Bindingの作成（`SPEC-110` §29 transaction B）で書く案。支払の前にはPaymentIntentのChargeが確定していないため採らなかった。(3) `payment_completed_at` を確定のtransactionの時刻にする案。Orderの `confirmed_at` と同じ値になり、Stripe上の支払の時刻を表さないため採らなかった。(4) Webhookの場合にEventの `created` を使う案。照合と管理者の復旧の経路にEventがないため採らなかった。
- 変更しない場合の影響: PR-L1-4b の確定のtransactionが4つの列を書かず、`API-ORD-003` の `receipt` が常に `null` になり、返金（PR-L1-7）の前提「成功Paymentが一意にcorrelate済み」をどの値で確かめるかが決まらない。
- 影響を受ける可能性がある仕様書: `SPEC-100`（§21。列・CHECK・indexは変えない。同じ変更で改めた）、`SPEC-110`（§32、§32.1、`API-ADM-REC-004`。応答は変えない。同じ変更で改めた）、`SPEC-150`（`REL-PAY-017`。同じ変更で改めた）、`SPEC-140`（`SEC-PAY-017` は表示のたびの照合であり、保存の時には照合しない。変更不要）、`SPEC-160`（`OBS-PAY-001` はPaymentIntent・ChargeのIDをrestricted logに許す。変更不要）、`SPEC-180`（§30.1 は保存済みの `stripe_receipt_url` を書き換えない。変更不要）、`SPEC-170`（§32のTest。同じ変更で改めた）。
- 範囲外として残す事項: 返金（§39）でStripeへ渡すPaymentIntent・Chargeの選び方と、Refundの照合での使い方。返金の実装（PR-L1-7）の前に確かめる。
- Pull Request #173 のレビューを受けて、記録したReceipt URLの寿命（Stripeの仕様で30日後に失効し、失効の後はStripeが元の取引のメールアドレスを確かめて新しいリンクを送る）と、本システムが失効の後もURLを書き換えず取得し直さないことを `PAY-ORD-013` に書いた（`SPEC-050` §23 がURL寿命を本書に委ねている）。
- **本書側反映:** §21 `PAY-CFM-015`、§42 `PAY-ORD-013`、§51。
- **残作業:** 実装（確定のtransactionの入力と書込み）はPR-L1-4bで、Stripeからの取り直し（展開を含む）はPR-L1-4c・4dで行う。

### 他仕様書のUCRの反映

`SPEC-150` `UCR-150-010`（Checkout Sessionの失効による支払可能性の終了）を、v2.6.0 で §6 の `EXPIRED` の定義（Checkout Sessionの有効期限の終了を含める）、§26（期限前の失効では一時確保を保持しない）、§11（失効後の回復を有効にしない）、§25 の表と `PAY-FLR-003`（Payment Deadlineの前に失効したSession（明示cancelの失効によるものを含む）の `checkout.session.expired` を処理し、未支払と失効を確かめた場合は、Payment Deadlineの前でも `EXPIRED`）、§27 の3（`SPEC-150` `REL-PAY-016` への参照）、§30（Checkout Session失効の行）へ反映した。§20 のWebhookの処理、§27 の手順とState、`PAY-FLR-002` は変えない。要求・理由・検討した別案は `SPEC-150` §67 に記録した。

`SPEC-150` `UCR-150-011`（Business Confirmation transactionの前提とConsistency Review Case）を、v2.7.0 で §19 `PAY-WHK-017` へ反映した。§19 の11・12は、transactionの前ではなく、確定のtransactionがlockの後に `SPEC-150` `REL-PAY-017` で確かめる（Pull Request #173 のレビューを受けて、§19 の「すべて検証できるまでBusiness Confirmationへ進めない」と、transactionの中でCaseを記録する規則の順序を合わせた）。要求・理由・検討した別案は `SPEC-150` §67 に記録した。

`SPEC-150` `UCR-150-012`（Webhookで確定しない分岐のCase・Receipt・Order）を、v2.8.0 で §10（3のcorrelationの値を必須にした。`PAY-CHK-005`）、§18 `PAY-WHK-013`、§19（4・6・7の扱い、冒頭と `PAY-WHK-017` に4のうちOrderのPurposeをtransactionの前の検証の例外とすること、`PAY-WHK-015`）、§20（`PREPARED` の扱い、`REVIEW_REQUIRED` の箇条、矛盾の定義）へ反映した。Order State、Event setは変えない。`PAY-CFM-015` の一時失敗は、`REL-PAY-018` の表の `condition` が同時に成り立つ場合に表を優先する例外を加えたほかは変えない。要求・理由・検討した別案は `SPEC-150` §67 に記録した。

`SPEC-150` `UCR-150-013`（Refund Recordに対応しない `refund.*` のEvent）を、v2.9.0 で §40 へ反映した。Order State、Refund State、Event setは変えない。要求・理由・検討した別案は `SPEC-150` §67 に記録した。

`SPEC-140` `UCR-140-005`（署名検証の成功の後の拒否）を、v2.5.0 で §17.1 手順3、§19 の2、`PAY-WHK-015`、§54 項目34へ反映した。`livemode` の不一致は §17.1 手順3でReceiptを作らずに拒否し、Reviewへ送らない。amount / currency / correlationの不一致のReviewは変えない。要求・理由・検討した別案は `SPEC-140` §101.11 に記録した。

`SPEC-110` `UCR-110-022`（`RECEIVED` / `REVIEW_REQUIRED` のReceiptがある同じEvent IDの再受信）を、v2.5.0 で `PAY-WHK-008` と §17.1 手順4へ反映した。条件付き更新と応答は `SPEC-110` §32 手順8・9・16・§32.2 にある。要求・理由・検討した別案は `SPEC-110` §66 に記録した。

`SPEC-030` `UCR-030-006`（金額の上限 `BR-SAL-011`。通貨の最小単位で99,999,999以下）を、v2.4.0 で `PAY-ORD-007` と §8 へ反映した。Order Item Snapshotの単価と小計、Order totalは上限を満たし、合計が上限を超えるOrderは作られない（`SPEC-110` §28）。Checkoutの入力の変換と決済Provider Adapterは上限を満たす金額を拒否しない。`PAY-ORD-009` と `PAY-CFM-014` の照合は変更しない。要求・理由・検討した別案は `SPEC-030` §28 に記録した。

`SPEC-030` `UCR-030-005`（販売対象の表示名称とOrder Item Snapshotの名称の規則 `BR-SAL-010`）を、v2.3.0 で §8 へ反映した。line itemの名称はSnapshotの名称をそのまま使い、決済Provider Adapterは `BR-SAL-010` を満たす名称を拒否しない。`PAY-CFM-014` の「line itemはOrder Item Snapshotから生成する」は名称にも当たり、変更しない。要求・理由・検討した別案は `SPEC-030` §28 に記録した。

`SPEC-030` `UCR-030-003`（支払前に終端したOrderのGoods Order Itemを `CANCELED` にする）を、v2.1.0 で §27の5、`PAY-FLR-004`、`PAY-FLR-008` へ反映した。要求・理由・検討した別案は `SPEC-030` §28 に記録した。§27に、取消のHTTP応答が `SPEC-110` `API-ORD-002`（`UCR-110-020`）にあることを参照として加えた。

本仕様のRefund authorizationは `SPEC-060` 既存の `recovery.exception.execute` を、`AR-ROLE-014` が要求する「対象・Precondition・Invariant保持Ruleを明示した特定Recovery operation」として本書で限定具体化しており、新しいRole / Permissionを追加しない。
