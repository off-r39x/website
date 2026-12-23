# ZeptoMail の技術確認（spike）の記録: S-0〜S-9

- 作成日: 2026-12-21
- 位置づけ: **仕様ではない**（正式仕様は `docs/specs/`。食い違ったら仕様が正）。[メール配信 Provider の変更](mail-provider-zeptomail.md) §4 の S-0〜S-9 を実機で確かめた結果の記録。仕様への反映は、`SPEC-120` などを改訂する仕様 PR（UCR-120-001、PR-SPEC-MAIL）で行う。
- 実施: 2026-12-09〜12-21、担当1。送信・画面の操作・受信箱の確認は利用者、script の作成と結果の集計は AI。
- 書かないもの: Secret（token、SMTP の password、Authentication Key、OAuth の値）、実在のアドレス、送信ドメイン（`<sending-domain>` と書く）、受信口の URL と path、Neon の project 名、`mailagent_key`・`webhook_request_id`・`request_id` の実値、IP アドレス。
- 時刻は、断りがなければ UTC。

---

## 0. 要点

1. **採用予定の形で送れる。** `client_reference` に `r39x-email/<uuid>/<n>` を入れて送信でき、Webhook に同じ値で戻る（S-1、S-3、S-5）。
2. **ZeptoMail は重複を抑止しない。** 同じ `client_reference` で 2 回送ると 2 通届く（S-4）。結果が分からない送信を自動で再送すると、二重に届くおそれがある。
3. **結果不明の送信は、Webhook の `client_reference` で照合できる。** client が応答を受け取る前に打ち切った送信が、実際に受理・配送され、Webhook で特定できた（S-4）。
4. **Webhook の署名を検証できる。** 入力は raw body だけ、鍵は画面に入れた文字列の UTF-8 のバイト列（S-6）。
5. **Webhook の再配信は、観測した 1 件では 3 回（最初から +10、+30、+70 分）だった。** 503 を返し続け、最初の到着から約 30.7 時間まで 4 回目より後の配信はなかった。それより後に届くか、条件で回数が変わるかは未確認。再配信は最初の署名と `ts` のまま届くので、`ts` の許容が 300 秒だと、再配信をすべて拒否する（S-5）。
6. **ログ API だけでは、`client_reference` から送信を確定できない。** 検索が完全一致ではなく、応答にも `client_reference` が載らない（S-7）。
7. **存在しない宛先も抑制済みの宛先も、送信時には 201 で受理される。** 失敗は後から Webhook で知らされる（S-8）。
8. **未解決の問題: Outlook.com 宛てが届かない。** ZeptoMail（JP）の送信 IP を含むネットワークを、Microsoft がブロックしていた（S-1）。Production の前に対応が要る。

---

## 1. 環境

| 項目 | 内容 |
|---|---|
| Data Center | JP |
| 送信 API・ログ API のホスト | `cpaas.zoho.jp` |
| SMTP のホスト | `smtp.zeptomail.jp` |
| OAuth のホスト | `accounts.zoho.jp` |
| Agent | `spike-business`（S-0、S-1、S-3〜S-9）、`dev-neon-auth`（S-2） |
| 送信ドメイン | `<sending-domain>`（DKIM と返送用 CNAME は認証済み） |
| 受信先 | `to#1`（Gmail）、`to#2`（Outlook.com）、`to#3`（携帯会社のメール）。どれも利用者が承認した非本番の受信先 |
| 届かないことを確かめる宛先 | `s8-nx@spike.invalid`、`s8-nullmx@example.com`（予約ドメインの合成アドレス） |
| Webhook の受信口 | spike 専用の Cloudflare Worker と KV。業務 API には登録していない |
| Neon Auth | dev（Free plan） |

---

## 2. 結果の一覧

区分は、**確認済み**（実機で確かめた）、**未確認**（試していない、または決め手がない）、**できない**（手段がない）。

| # | 確認したこと | 区分 | 反映先 |
|---|---|---|---|
| S-0 | 検証用の Webhook 受信口 | 確認済み | （準備） |
| S-1 | API のホスト、認証、最小の送信 | 確認済み。Outlook.com 宛ては不達 | OPEN-MAIL-1 |
| S-2 | Neon Auth の SMTP | dev は確認済み。staging は未確認 | OPEN-MAIL-9 |
| S-3 | `client_reference` の長さと文字 | 確認済み | OPEN-MAIL-2 |
| S-4 | 重複の抑止、結果不明の送信 | 確認済み。5xx は未確認 | OPEN-MAIL-3 |
| S-5 | Webhook の event、payload、再配信 | 確認済み。再配信の上限と、404・503 以外の応答での挙動は未確認 | OPEN-MAIL-4 |
| S-6 | 署名の検証、鍵の入れ替え | 確認済み | OPEN-MAIL-5 |
| S-7 | ログ API | 確認済み | OPEN-MAIL-6 |
| S-8 | bounce、抑制 | 確認済み。苦情（complaint）の実配信はできない | OPEN-MAIL-7 |
| S-9 | 送信量の制限、sandbox | 確認済み。429 の応答の形は未確認 | OPEN-MAIL-3 |

OPEN-MAIL-8（Agent の構成）と OPEN-MAIL-10（送信ドメインを Production と staging で兼ねるか）は運営が決める項目で、spike の対象ではない。

---

## 3. 各項目の結果

### S-0 検証用の Webhook 受信口

- 受信口を Cloudflare Worker に作り、`spike-business` の Webhook に登録した。画面からのテスト配信が 200 で記録され、header と raw body を取り出せた。
- 当初の案（PC と Cloudflare の quick tunnel）は、トンネルの作成が 429 で失敗したため使わなかった。
- Webhook で選べる event は「一時的な不達」「恒久的な不達」「苦情報告」「送信済み」の 4 つ。開封とクリックは、追跡を有効にしないと選べない。
- 署名の鍵（認証キー）は、Webhook の編集画面ではなく、**Webhook の一覧の画面の右上「認証キー」**で設定する。利用者が値を決めて入力する。設定するまでは、配信に署名が付かない。画面の説明には「暗号化」「復号」とあるが、実際に行われるのは署名だけで、body は平文の JSON だった。

### S-1 API のホスト、認証、最小の送信

- `POST https://cpaas.zoho.jp/v1.1/email`、`Authorization: Zoho-enczapikey <token>` で送信できた。成功は **201** で、`request_id` が返る。message ID と `client_reference` は応答に含まれない。
- 観測した error。形は `{"error": {"code", "message", "details": [...]}}`。

| HTTP | `error.code` | 意味 | 起こした操作 |
|---|---|---|---|
| 400 | `TM_3201` | Mandatory Field missing | `subject` なし |
| 401 | `TM_4001` | Access Denied | 合成の不正な token |
| 413 | `TM_8001` | Size Exceeded | 512 文字以上の `client_reference`（S-3） |

- 到達の結果（利用者の確認）:

| 受信先 | 結果 |
|---|---|
| `to#1`（Gmail） | 受信箱に届いた。`Authentication-Results` で SPF、DKIM、DMARC がすべて pass |
| `to#2`（Outlook.com） | **不達。** 201 の約 6 秒後に、Microsoft が送信 IP のブロック（`5.7.1`、`S3150`）を理由に拒否した |
| `to#3`（携帯会社のメール） | 受信箱に届いた。SPF などの判定は、アプリで header を見られず未確認 |

- `to#2` の不達は宛先の誤りではない。ZeptoMail は「恒久的な不達」（理由 `ip-issues`）に分類した。**hard bounce だけを根拠に、宛先を無効と扱うことはできない。**
- `track_clicks: false` のとき、本文のリンクは書き換えられなかった。

### S-2 Neon Auth の SMTP（dev）

- Neon の Free plan で Custom SMTP provider を設定できた（`smtp.zeptomail.jp`、port 587、username `emailapikey`）。
- 確認メール（link）、Email OTP、Magic Link の 3 つが `to#1` の受信箱に届き、確認・sign-in まで完了した。メールに書かれた有効期限は、OTP が 10 分、Magic Link が 5 分。
- メールは `dev-neon-auth` の Agent に記録され、`spike-business` には出なかった。用途ごとの Agent の分離は成り立つ。
- テンプレートは Neon の既定（英語）で、件名に Neon の project 名が入る。
- Magic Link は、callback URL に `neon_auth_session_verifier` を付けて戻る。
- dev の設定を `SPEC-180 §18.1` に合わせた（Verify at Sign-up と Magic Link を有効、Magic Link の期限を 5 分）。
- 未確認: staging、port 465、期限切れの Magic Link、password reset のメール。

### S-3 `client_reference` の長さと文字

- `r39x-email/<uuid>/1_a.b:c-d`（57 文字。`/`、`-`、`_`、`.`、`:` を含む）は 201 で、Webhook に同じ値で戻った。
- 256 文字と 257 文字も 201 で、Webhook に同じ値で戻った。512 文字と 1000 文字は 413。**上限は 257〜511 文字の間**にある。受理されるたびに 1 通届くため、これ以上は絞り込まなかった。
- 採用予定の形式は 60 文字未満で、十分に収まる。

### S-4 重複の抑止、結果不明の送信

| 試したこと | 結果 |
|---|---|
| 同じ内容を、別の `client_reference` で 2 回 | 2 回とも 201。2 通届いた |
| 同じ内容を、同じ `client_reference` で 2 回 | 2 回とも 201（`request_id` は別）。**2 通届いた** |
| 本文を変え、同じ `client_reference` で 2 回 | 2 回とも 201。2 通届いた。拒否されない |
| 新しい接続で、50、200、500 ms 後に打ち切り | 3 回とも届かなかった |
| 確立済みの接続で、40 ms 後に打ち切り | client は応答を受け取れなかったが、**受理されて届いた** |

- 最後の例では、Webhook に送信時の `client_reference` と、client が受け取れなかった `request_id` が載っていた。
- 201 の応答時間は 56〜1,322 ms。接続を作る最初の request が長い。
- 5xx と、ZeptoMail 側の timeout は 1 回も起きなかった（起こす手段がない）。

### S-5 Webhook の event、payload、再配信

**payload**

- Content-Type は `application/json; charset=UTF-8`。1 つの request に event は 1 つだった。`event_name` と `event_message` は配列。
- `client_reference` と `request_id` は、送信時の値と完全に同じ。`webhook_request_id` は別の値で、配信ごとに決まる。
- 観測した `event_name`:

| `event_name` | 画面の名前 | 観測した配信 |
|---|---|---|
| `delivered` | 送信済み | 実際の送信 |
| `hardbounce` | 恒久的な不達 | 実際の送信 |
| `softbounce` | 一時的な不達 | テスト配信だけ |
| `fbl_compliant` | 苦情報告 | テスト配信だけ |
| `email_open` | （一覧にない） | テスト配信だけ |

- `delivered` は、受信側のサーバーが受け取ったことを表す。受信箱に入ったことは表さない。
- `delivered` は、送信の約 10〜22 秒後に届いた。
- `email_open` のサンプルには、市区町村や緯度・経度などの位置情報の項目がある。`email_info.remote_ip` には、API を呼んだ側の IP とみられる値が入る。どちらもログに残さない扱いが要る。

**再配信**

- 404 と 503 を返すと再配信された。それ以外の応答（202 や 204 などほかの 2xx、ほかの 4xx・5xx、応答の遅れ）での挙動は未確認。200 を返した後の再配信は観測していない。
- 503 を返し続けた観測（最初の到着は 2026-12-20 18:47:18Z）:

| 到着（UTC） | 最初からの経過 | 前回との間隔 |
|---|---|---|
| 18:47:18 | 0 分 | - |
| 18:57:20 | 10 分 | 10 分 |
| 19:17:22 | 30 分 | 20 分 |
| 19:57:24 | 70 分 | 40 分 |

- 4 回目の後、2026-12-22 01:27Z（最初の到着から約 30.7 時間）まで再配信はなかった。間隔が倍に延び続けるなら +150、+310、+630、+1,270 分にも届くはずだが、どれも届かなかった。**この 1 件の配信では、約 30.7 時間の観測の範囲で、再配信は 3 回だった。** 観測の後に再配信が届くか、event の種類や応答の code などの条件で回数が変わるかは未確認。
- 4 回の配信がすべて失敗した後も、Webhook は画面で有効のままだった（利用者の確認）。
- 別の配信（hard bounce）でも、同じ 10、20、40 分の間隔を確認した。
- 再配信では、raw body、`webhook_request_id`、署名、`ts` が最初の配信と同じだった。4 回目の `ts` は約 70 分前の時刻になる。
- 含意: 受信口が約 70 分を超えて止まると、その間の event は再配信では戻らないおそれがある。逆に、70 分より後に再配信が届かないことも保証されていない。受信処理は、どちらも前提にしない。

### S-6 署名の検証、鍵の入れ替え

- header は `producer-signature: ts=<13 桁のミリ秒>;s=<percent-encode した標準 Base64>;s-algorithm=HmacSHA256`。
- `s` を URL decode、Base64 decode した値が、**raw body だけを入力とする HMAC-SHA256** と一致した。鍵は**認証キーの文字列の UTF-8 のバイト列**。body を 1 byte 変えると一致しない。
- `ts` は署名の入力に含まれないので、`ts` の書き換えは署名では検出できない。
- 鍵を変えた直後の挙動:

| 配信 | 署名の鍵 |
|---|---|
| 変更の後に始まった配信 | 新しい鍵（1 分以内に反映） |
| 変更の前に始まった配信の再配信 | **古い鍵のまま** |

- 含意: 受信側は、鍵を変えた後も、古い鍵で署名された再配信を受け付ける必要がある。観測した再配信は最初から 70 分までだが、上限は確認できていないので、古い鍵を残す期間を観測値だけで決めない。
- `x-trans-secret`、`x-mac-algo`（値は `HmacSHA1`）、`subscription-key` という header も付く。資料に記載がなく、用途は未確認。`x-trans-secret` と `subscription-key` は、認証キーそのものとは一致しなかった。
- 観測した範囲では、送信元の IP は 1 つの範囲（/24）に収まっていた。公開された一覧はない。

### S-7 ログ API

- `GET https://cpaas.zoho.jp/v1.1/email`、`Authorization: Zoho-oauthtoken <access token>`、scope `Zeptomail.email.READ` で読めた。OAuth は Self Client で取得した（access token の有効期間は 1 時間）。
- 行は `data.logs[]` にある。**行に `client_reference` は含まれない。**
- **`client_reference` での検索は完全一致ではない**:

| 検索した値 | 結果 |
|---|---|
| 送信した値の先頭 30 文字だけ | 当たる |
| 大文字に変えた値 | 当たる |
| 末尾を `…/1_a.b:c-d` から `…/1_a.b:c-1` に変えた値 | 当たる |
| 末尾を `…/1` から `…/2` に変えた値 | 0 件 |
| 同じ値で 2 回送った場合 | 2 行返る |

- `request_id` での検索は、1 行だけが一致した。
- 送信からログに載るまで 64.9、73.9、74.0 秒（3 通）。**送信の直後にログにないことは、受理されなかったことを意味しない。**
- `email_info.status` は全行 `processed` で、配送の結果を表さない。観測した 25 行では、`email_delivery_details` が次の形だった。

| 行の結果 | `email_delivery_details` | 行数 |
|---|---|---|
| 配信済み（`is_delivered=true` の絞り込みで返った行） | 空の object | 19 |
| hard bounce | `hardbounce[]` | 5 |
| 抑制 | `mailfailure[]` | 1 |

- 配信済みの行には、配送済みを積極的に示す項目がなかった。配送を待っている行や、結果が出る前の行を、それと分かる形では観測していない。**空の object だけで配送済みと確定できるかは未確認である。**

- `limit` の上限は 50（51 以上は 422 `GE_115`）。`offset`、日付、`is_delivered` の絞り込みは効く。`agent_key` は使えない（400 `TM_3301`）。`mailagent_key` での絞り込みは未確認。
- 含意: 応答を受け取れなかった送信（`request_id` が分からない送信）は、ログ API だけでは確定できない。

### S-8 bounce、抑制

すべて、**送信 API は 201 で受理**した。失敗は送信の約 3〜13 秒後に Webhook で届いた。

| 宛先 | `event_name` | `event_data[].object` | `reason` |
|---|---|---|---|
| 存在しないメールボックス | `hardbounce` | `hardbounce` | `bad-mailbox` |
| 存在しないドメイン（`.invalid`） | `hardbounce` | `hardbounce` | `uncategorized-bounce` |
| null MX のドメイン（`example.com`） | `hardbounce` | `hardbounce` | `uncategorized-bounce` |
| 抑制リストに入れた宛先 | `hardbounce` | **`mailfailure`** | `email-suppression` |

- 抑制は専用の event ではなく、`hardbounce` の event で届く。見分けるには `object` か `reason` を見る。
- 「自動メール抑制」の設定は既定で無効で、hard bounce になった宛先は抑制リストに入らなかった。無効のまま運用することを、利用者が決めた（2026-12-10）。
- bounce と抑制による失敗は、12/20〜12/21 に計 5 件で、計画の上限（3 件）を超えた。原因は、宛先の入れ違い 1 件と、抑制リストに入れる前の送信 1 件。
- 苦情（complaint）は、模擬の送信ができず、受信箱で迷惑メールに指定すると受信先に影響するおそれがあるため、試していない。

### S-9 送信量の制限、sandbox

- 送信 API の応答 26 件に、rate limit、残量、`Retry-After` を示す header はなかった。資料にも記載がない。429 は 1 回も起きず、応答の形は未確認（負荷はかけていない）。
- Agent の設定に「送信回数の上限」があり、止める上限と警告の上限を別々に設定できる。どちらも未設定。
- 無料の 1 クレジット（10,000 通）の有効期限は 2027-01-08。自動チャージは無効。
- クレジットの消費: 受理された送信 25 通に対して、画面の残りは 9,976 通（24 通の消費）だった。**1 通分の差の理由は未確認**（画面の反映の遅れか、抑制などで数えられない送信があるか）。hard bounce になった送信の大半は消費に数えられている。拒否された送信（400、401、413）が数えられるかは、この差のため断定しない。
- sandbox は、Agent の作成画面で選べる。使っていないので、挙動は未確認。
- 宛先の制限や承認待ちの表示はなかった。1 通あたりの宛先数と大きさの上限は、画面にも資料にも見当たらない。

---

## 4. 資料と違った点、資料に記載がなかった点

[メール配信 Provider の変更](mail-provider-zeptomail.md) §1（2026-11-17 の資料の読取り）に対する答え。

| 項目 | 資料 | 実機 |
|---|---|---|
| 送信 API のホスト | `api.zeptomail.com` と `cpaas.zoho.com` が混在 | JP は `cpaas.zoho.jp` |
| SMTP のホスト | `smtp.zeptomail.com` | JP は `smtp.zeptomail.jp` |
| error の code の位置 | `data.error_code` | `error.code` |
| `client_reference` の最大長 | 未記載 | 257 文字は可、512 文字は不可 |
| 重複の抑止 | 未記載 | ない |
| Webhook の `request_id` | 送信 API と同じかは未記載 | 同じ |
| Webhook の body の形式 | 未記載 | JSON（UTF-8） |
| Webhook の再配信 | 未記載 | 503 を返し続けた 1 件で、+10、+30、+70 分の 3 回。その後、約 30.7 時間まではなかった。上限は未確認 |
| 鍵を変えた直後の署名 | 未記載 | 新しい配信は新しい鍵、再配信は古い鍵 |
| ログ API の行の位置 | `data[]` | `data.logs[]` |
| ログ API の `status` | 例は `delivered` | 全行 `processed` |
| ログ API の検索 | 完全一致かは未記載 | 完全一致ではない |
| hard bounce の自動の抑制 | 未記載 | 設定があり、既定で無効 |

---

## 5. 未確認の項目と後続

| 項目 | 理由 | 確かめる時期 |
|---|---|---|
| **Outlook.com への到達** | Microsoft が送信 IP をブロックしている | Production の前。Zoho のサポートへの問い合わせが要る（未送信） |
| staging の Neon Auth の SMTP | staging の Neon が未作成 | staging の作成後 |
| Webhook の再配信の上限と、404・503 以外の応答での挙動 | 観測は 503 を返し続けた 1 件（約 30.7 時間）と 404 だけ。資料に記載がない | 受信処理と鍵の入れ替えを設計するとき。それまでは上限がないものとして扱う。Zoho のサポートに問い合わせる手もある |
| ログ API で、配送の結果が出る前の行の形（`email_delivery_details` が空の object になるか） | 配送を待っている行を、それと分かる形で観測していない | ログ API を使うことになったとき |
| 5xx と 429 の応答の形 | 起こす手段がない | 発生したときに記録する。それまでは結果不明として扱う |
| soft bounce と苦情の実際の配信 | 起こす手段がない | 同上。テスト配信の形だけを確認した |
| クレジットの消費の 1 通の差 | 決め手がない | 購入量を見積もるとき |
| クレジットの追加購入 | 無料分は 2027-01-08 に失効する | 失効の前（運営） |

気づいた点（spike の範囲外）: dev の Neon Auth の Google OAuth は、Neon の共有の credential を使っている。`SPEC-180 §18.1` は Production での共有の credential を許可しないので、staging と Production では自前の credential が要る。

---

## 6. 後片付け

| 項目 | 状態 |
|---|---|
| S-2 で作った合成の利用者 3 人の削除 | 済み（2026-12-10） |
| OAuth の refresh token の失効 | 済み（実行のたびに失効させた） |
| OAuth の Self Client の削除 | 済み（2026-12-22） |
| `spike-business` の Webhook の登録の削除 | 済み（2026-12-22） |
| 受信口の Worker と KV の削除、Cloudflare からの logout | 済み（2026-12-22。KV に置いた raw body も消えた） |
| spike で使った送信 token と認証キーの無効化 | 済み（2026-12-22） |
| 手元に保存した raw body と結果ファイルの削除 | 未（本書の PR のマージ後） |
| 抑制リストの `s8-nullmx@example.com` | 残す（予約ドメインの合成アドレス） |
| dev の Neon Auth の SMTP の設定 | 残す（dev で使い続ける） |
