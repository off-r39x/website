# r39x 全体スケジュールと手順書

- 書き出し日: 2026-11-18。計画時点の文書を 1 つにまとめたもの。**仕様ではない**（正式仕様は `docs/specs/`。食い違ったら仕様が正）。
- 元の文書: `docs/release/release-schedule.md`、`docs/release/release-runbook.md`、担当1・担当2の作業手順書（`ref/planning/`、リポジトリ外の計画メモ）。元の文書を更新しても、このファイルは自動では追随しない。
- 同じ内容の HTML 版: [r39x-schedule-and-procedures.html](r39x-schedule-and-procedures.html)

## 目次

1. [全体スケジュール](#schedule)（元: `docs/release/release-schedule.md`）
2. [手順書](#runbook)（元: `docs/release/release-runbook.md`）
3. [担当1 手順書](#owner1)（元: `20261113-backend-owner1-work-procedure.md`）
4. [担当2 手順書](#owner2)（元: `20261118-frontend-owner2-work-procedure.md`）

---

<a id="schedule"></a>

## リリースに向けた全体スケジュール（v2）

- 作成日: 2026-11-17（v2。v1 は 2026-11-12 の「リリース計画ノート」）
- 位置づけ: **仕様ではない**（正式仕様は `docs/specs/`）。週ごとの作業、担当、依存、チェックポイントをまとめた作業文書。
- 関連: [手順書](#runbook)、[メール Provider の変更（Resend → ZeptoMail）](../release/mail-provider-zeptomail.md)
- 体制: **担当1 = バックエンド**、**担当2 = フロントエンド中心（Web、環境、Worker、通知、管理画面）**、**運営者 = プロジェクト所有者（外部申請、決定、承認）**。2 名 + AI エージェント（planner → tester → coder → reviewer）。
- 目標: **機能フリーズ 2027-01-23、本番公開 2027-02-08 の週。** 週は目安で、確定した見積りではない（§7）。

### v1 からの変更点

| # | 変更 | 影響 |
|---|---|---|
| 1 | **メール配信を Resend から Zoho ZeptoMail に変更**（2026-11-17 決定） | 仕様 PR を 1 本追加（PR-SPEC-MAIL、W5 末マージ目標）。技術確認 spike を W2〜W3 に追加。通知の Provider 依存部分（L3-1・L3-2）は W6 以降に着手。**調査結果では、二重送信防止の代替設計（M-1）が唯一の設計判断で、残りは Provider adapter の書き直し（169 行相当）と機械的な置換・追随。**外部申請に ZeptoMail の審査（2 営業日）を追加 |
| 2 | #41・#46 は **11/15 にマージ済み** | 基盤の PR は完了。S0-1（構成分割）が着手可能 |
| 3 | PR-S0-0c は取込みではなく**再実装**（実装ブランチが存在しない） | W1 の作業に含める |
| 4 | Goods / Karaoke は**簡易スコープ内**（2026-11-13 決定）。表は仕様どおり全部作り、公開読取と購入可否の照会だけ出す | 仕様 PR（RELSCOPE）が先行。PR-GK-1〜6 を追加 |
| 5 | 仕様 PR は 4 本（RELSCOPE、SEED、IDM、MAIL） | 優先順は §4 |
| 6 | PR #51 のレビュー対応（2026-11-17）: M1 の前提 PR の配置（§2.1）、Webhook の検証用受信先 S-0（W2）、class 名と CI の整合（M-5）、M-6 の鍵併用、M-1 の推奨を案 A へ、W11 に余白がない前提での再判定（§6.1）、W9 の祝日 | **M-5 案 A（class ID 維持）、M1 案 A、M-1 案 A、M-6 ② は 2026-11-17 に運営者が決定。M-3、PR-SPEC-MAIL 遅延時の扱い（§6.1）は未確定（要判断）** |

---

### 1. カレンダー

| 週 | 開始日 | 備考 |
|---|---|---|
| W1 | 11/16 | 今週。11/17 時点で稼働中 |
| W2 | 11/23 | 11/23 祝日 |
| W3 | 11/30 | |
| W4 | 12/7 | |
| W5 | 12/14 | |
| W6 | 12/21 | 12/25 を実質の最終日にする |
| W7 | 12/28 | 年末休止（実質半週） |
| W8 | 1/4 | |
| W9 | 1/11 | **1/11（月）成人の日。W9 の初日が祝日** |
| W10 | 1/18 | **機能フリーズ 1/23** |
| W11 | 1/25 | |
| W12 | 2/1 | |
| W13 | 2/8 | **本番公開（目標）** |

---

### 2. マイルストーン

| # | 時期 | 到達点 | 証拠 |
|---|---|---|---|
| M0 | W1 末（11/20） | 基盤の整理（#41 / #46 済み、PR-S0-0c）。外部申請の提出（ZeptoMail、Stripe、ドメイン） | PR の状態、申請の提出記録 |
| M1 | W2 末（11/27） | S0 完了（構成分割、共通ミドルウェア）。Neon Auth の確認メールが ZeptoMail SMTP で届く。API client と Auth port の接続準備（W-2）。**公開読取 API と公開ページの実 API 接続は、前提の PR-L2-2・L2-3・PR-SEED が W3 のため、M2（W3 末）に置く（案 A、決定。§2.1）** | `dev` の CI、staging |
| M-SPK | W3 末（12/4） | ZeptoMail の技術確認（S-0〜S-9）の記録。**M-1（結果不明の扱い）の判断材料がそろう** | spike の記録 |
| M2 / checkpoint 1 | W3 末（12/4） | 登録 → ログイン → `/self/principal` が staging で通る。PR-L1-1a（orders 系の表）が `dev` にマージ。**公開ページが実 API を読む（M1 から移した項目。§2.1 の案 A）** | 互換性結果、migration、staging の公開ページ |
| M3 | W5 末（12/18） | **staging で Stripe テスト決済 → Ticket 発行。PR-SPEC-MAIL がマージ** | L1-4 の結合テスト、仕様のマージ |
| M4 / checkpoint 2 | W6 末（12/25） | Ticket / QR 表示、入場確認、全額返金。ZeptoMail adapter の新設 | hot concurrency の結果 |
| M5 / checkpoint 3 | W9 末（1/15） | 通知・照合・Consistency Review が結合。管理画面が操作できる | Reliability / Recovery suite |
| M6 | W10 末（1/23） | **機能フリーズ。** G1〜G8・G10 が clean pass | CI の最初の gating failure と修正後の clean run |
| M7 | W11〜W12 | staging 総合検証、G9（ZeptoMail・Stripe の非本番）、本番環境、migration 予行 | `release-manifest.json`、予行の記録 |
| M8 | W13（2/8 週） | 本番公開、release accepted | `SPEC-180 §45.2`、`SPEC-200 §40` |

#### 2.1 M1 の公開 API 接続と、前提 PR の配置（決定: 案 A、2026-11-17 運営者承認）

矛盾: M1 は W2 末（11/27）に「公開読取 API と公開ページが実 API」を求めるが、前提の **PR-L2-2（公開・販売系の 8 表）、PR-L2-3（公開読取）、PR-SEED は W3**（§3、手順書 §2.2）にある。PR-L2-2 は PR-SPEC-RELSCOPE のマージ（W1〜W2）を待つため、W2 の前半までに着手できるとは限らない。

| 案 | 内容 | 影響 |
|---|---|---|
| **A（決定）** | **M1 から公開 API 接続を外し、M2（W3 末）へ移す。** W2 の担当2は W-2（API client と Auth port の接続準備）まで。W-3（公開ページを実 API へ）は W3（PR-L2-3・PR-SEED のマージ後）。M1 は「S0 完了 + Neon Auth のメール」にする | 担当1の W2 を増やさない。担当2の W3 に W-3 が加わる（W3 は spike S-3〜S-9、W-4、L3-3 があるため、W-3 を W3 の後半に置き、W-4 と順序を入れ替える余地を残す）。M2 の完了条件が 1 つ増える |
| B | **PR-L2-2、PR-L2-3、PR-SEED を W2 に前倒しする。** 担当2の W-3 も W2 に残す | 担当1の W2（S0-1・S0-3・S0-5、仕様 PR の起票）に収まるかが問題。RELSCOPE を W1 内にマージする必要がある。収まらない場合は PR-S0-3 の後ろ倒しが要る |

**決定（2026-11-17、運営者承認）: 案 A。** 本書の §2 の M1 と §3 の W2・W3 は案 A の配置である。案 B（前倒し）は採らない。後から案 B へ変える場合は、§3 の W2・W3 の担当1・担当2の欄と M1 を差し替える。

---

### 3. 週次スケジュール

凡例: ★ 節目、⚠ 判断・外部待ち。PR の記号（PR-S0-2 など）は担当1の手順書での呼び名。WP（L1-2、L3-1 など）は作業計画書の呼び名。

| 週 | 運営者 | 担当1（バックエンド） | 担当2（フロントエンド + L3） | 節目 |
|---|---|---|---|---|
| **W1**<br>11/16 | ⚠ **ZeptoMail 申請**（アカウント作成、審査、**Data Center の初回決定（M-3。日本を選べるか申請画面で確認）**、Agent 4 つ）。Stripe 本番審査の申請。ドメイン取得、Cloudflare / Access。Google OAuth。**決定: D-2（RELSCOPE）、D-3（SEED、IDM）** | 作業ブランチを `origin/dev` に同期。**PR-S0-0c**（`55P03` の retry、405 / 415、文書更新）。仕様 PR の下書き（RELSCOPE を最優先）。PR-S0-2（DB の骨組み）、PR-S0-4（`audit_events`） | 環境の枠（Pages / Railway / Redis の staging、Neon の staging）。L3-8（デプロイ CI）に着手。#42〜#45 の確認。Neon Auth の実機確認（ブラウザ側）。ZeptoMail の **staging 用 Agent 2 つ**（業務 / Neon Auth）の準備 | M0 |
| **W2**<br>11/23 | ZeptoMail の審査結果、ドメインの DKIM + CNAME を DNS へ。⚠ **決定: R-7（受入の扱い）、SEED、IDM** | PR-S0-0c のマージ。**PR-S0-1a / 1b**（契約と route の分割）。PR-S0-3a〜3c（エラー、ページング、冪等性入力）。PR-S0-5（通知の型）。仕様 PR（RELSCOPE、SEED、IDM）の起票 | **ZeptoMail spike S-0〜S-2**（**S-0: Webhook の検証用受信先の準備と到達性（Verify 200）**、S-1: 送信、S-2: Neon Auth の SMTP 設定）。W-2（API client と Auth port の接続準備）。L3-8 の続き | M1（11/27） |
| **W3**<br>11/30 | spike の確認（実機の合否を共有） | RELSCOPE のマージ後に **PR-L2-2**（8 表）、PR-GK-1、**PR-L1-1a**（orders 系）。PR-L2-3（公開読取）。PR-L2-1a / 1b（Profile）。PR-SEED | **spike S-3〜S-9**（`client_reference`、重複、Webhook（S-0 の受信先）、署名と鍵の入れ替え、Email logs、bounce、制限）。**W-3（公開ページを実 API へ。PR-L2-3・PR-SEED のマージ後。案 A）**。W-4（購入導線）。L3-3（スケジューラ基盤） | **M-SPK、M2（12/4）** |
| **W4**<br>12/7 | M-1（案 A）、M-5（案 A）、M-6（②）は 2026-11-17 決定済み。spike の結果を PR-SPEC-MAIL へ反映。**M-3（未確定）は W1 の決定の確認と法務表示への反映の整理** | PR-GK-2・3、PR-L1-1b・1c。**PR-L1-2a〜2e**（購入開始）。PR-L2-1c（実 Neon の差異）。**PR-SPEC-MAIL の起票**（spike の結果を反映） | W-5（マイページ）。管理画面の枠（W-6 開始）。spike の記録の整理、Stripe のテスト準備 | |
| **W5**<br>12/14 | PR-SPEC-MAIL のレビュー・承認 | **PR-L1-3a〜3d**（Stripe Checkout）、**PR-L1-4a〜4d**（Webhook、確定）。PR-SPEC-MAIL のレビュー対応・**マージ**（M-5 案 B なら class の改名と registry・テストを同じ PR に含む） | W-4・W-5 の接続。staging で決済 → Ticket の結合。管理画面（注文） | **M3（12/18）、PR-SPEC-MAIL** |
| **W6**<br>12/21 | Stripe 本番審査の状況確認 | PR-L1-5a〜5d（Ticket / QR）、PR-L1-6a・6b（入場確認）、PR-L1-7a〜7d（返金）。（M-RL は不要。class ID `resend_webhook` を維持する。M-5） | **L3-1a**（ZeptoMail adapter、`SPEC-120 §40` の表の草案）。W-6（管理画面: 注文・返金・Ticket） | **M4（12/25）** |
| **W7**<br>12/28<br>半週 | （年末休止） | PR-L2-4（Role）、PR-L2-7（注文・Ticket の管理参照） | L3-1b（Email Worker）、L3-2（Webhook 取込み）。管理画面の続き | |
| **W8**<br>1/4 | 法務表示（特商法、規約、プライバシー）の確定 | PR-L2-5（公開情報管理）、PR-L2-6（販売設定）、PR-GK-4 | **L3-4・L3-5**（照合ジョブ）。スタッフ入場確認画面、Role 管理画面 | |
| **W9**<br>1/11 | | PR-GK-5、**L2-8**（Rate Limit の仕上げ、観測性、#42・#44・#45 の反映） | L3-6（Consistency Review と画面）、残りの管理画面 | **M5（1/15）** |
| **W10**<br>1/18 | | **G1〜G8・G10 の消化**、不足テストの補充 | **L3-7**（バックアップ、restore）、実 API 向け E2E、Pages の本番設定、保護 header（#31） | **M6（1/23）** |
| **W11**<br>1/25 | Stripe 本番審査の完了確認。本番の ZeptoMail Agent・本番ドメインの確認 | staging 総合検証、セキュリティ確認。**G9 の Stripe 部分** | **G9 の ZeptoMail 部分**、staging 総合、本番環境構築、migration 予行 | M7 |
| **W12**<br>2/1 | 本番の Secret の投入承認 | 本番 promotion 判定（`SPEC-200 §39`）、approval | 本番の Secret（Railway Sealed Variables）、手順書、ロールバックの確認 | |
| **W13**<br>2/8 | **公開の承認** | 本番 migration、少額の実決済と返金の疎通 | 本番デプロイ、監視、観察 10 分 | **M8** |

> W4〜W5 は担当1の負荷が最も高い（購入・決済・仕様 PR の同時進行）。M-5 は class ID を維持する案 A に決めたため、PR-SPEC-MAIL は仕様の文言だけで、W5 の担当1は増えない。W7 は半週で、L3-1b・L3-2 は ZeptoMail の仕様確定後の実装になるため、**W5 末の PR-SPEC-MAIL が遅れると W6〜W8 の担当2が詰まる**（再判定は §6.1）。**W11 に余白はない**（G9、staging 総合、本番環境構築、migration 予行が入っている）。

---

### 4. 仕様 PR（実装より先にマージするもの）

`AGENTS.md §7`、`SPEC-000 §8` のとおり、仕様の変更は実装より先に Canonical Owner を改訂する。実装 PR に仕様の改訂を混ぜない。

| 順 | PR | 内容 | 決定者 | マージ目標 | 待たせる作業 |
|---|---|---|---|---|---|
| 1 | **PR-SPEC-RELSCOPE** | Goods / Karaoke を簡易スコープ内にする（出さない Operation の一覧、受入の扱い、Cart の `GOODS` 経路）。`UCR-RELSCOPE-001` | 運営者（R-1〜R-8、N-A、N-B） | **W1〜W2** | PR-L2-2 以降の Goods / Karaoke の表と API |
| 2 | **PR-SPEC-SEED** | Event・Entry Offering などの初期データの作り方 | 運営者 | W2〜W3 | PR-SEED、staging の公開ページ結合 |
| 3 | **PR-SPEC-IDM** | Transport Idempotency の replay 記録の保存先 | 運営者 | W2〜W3 | PR-S0-3d（`409 IDEMPOTENCY_KEY_REUSED`） |
| 4 | **PR-SPEC-MAIL** | メール Provider を ZeptoMail に変更。冪等性・照合・Webhook・設定・Secret の改訂。**仕様だけを先にマージすると既存の CI が落ちる項目（class 名・値）がある**ため、**Rate Limit の class ID `resend_webhook` と値は変えない**（M-5 案 A、決定） | 運営者（M-1〜M-6） | **W5 末（12/18）** | L3-1（W6） |

---

### 5. 依存関係とクリティカルパス

```text
運営者: ドメイン ─┬─ ZeptoMail 審査・DNS ─ M-SPK(S-0 は W2、S-1〜S-9 は W2〜W3) ─ PR-SPEC-MAIL(W4〜W5) ─ L3-1a(W6) ─ L3-1b/L3-2(W7〜)
                 ├─ Stripe 審査 ───────────────────────────────────────────────────────── G9 / 本番(W11〜)
                 └─ Cloudflare / Google OAuth / Neon / Railway

担当1: PR-S0-0c ─ S0-1 ─ S0-3 ─ L2-2 ─ L1-1a ─ L1-2 ─ L1-3 ─ L1-4 ─┬─ L1-5 ─ L1-6
        PR-SPEC-RELSCOPE ──────┘                                    └─ L1-7
担当2: L3-8(環境・CI) ─ W-2/W-3 ─ W-4/W-5 ─ L3-1 ─ L3-2 ─ L3-4/L3-5 ─ L3-6 ─ L3-7
```

- **クリティカルパス:** 仕様 PR（RELSCOPE）→ PR-L2-2 → PR-L1-1a → L1-2 → L1-3 → L1-4 → L1-5。購入が確定して Ticket が発行できるまで（M3）が最重要。
- **ZeptoMail の経路:** 審査（2 営業日）と DNS 反映（24〜48 時間）が最初の待ち。**Neon Auth の確認メール（W2）に必要**なので、W1 に申請する。
- 担当1と担当2の受け渡し点: S0-5 の型（W2）、`reconcile*` の型（PR-L1-3d、W5）、`releaseOrderResources()` の型（PR-L1-2e、W4）、Email 関連の表の採番（L3-1a、W6）、共通ファイルの解禁（PR-S0-1b、W2）。

---

### 6. チェックポイント

| 時期 | 確認 | 未達の場合 |
|---|---|---|
| W3 末（12/4） | PR-L1-1a が `dev` にマージ済みか。Neon Auth の互換性結果が出たか。**ZeptoMail の spike（S-0〜S-9）が終わったか。公開ページが実 API を読めているか（案 A）** | PR-L1-1a が未達なら調整 C（L2-4・L2-5・L2-6 を担当2へ。担当2の W6〜W8 が重なるため、§6.1 の再判定と同時に行う）。Neon Auth に大きな差異があれば UCR を先に出す。spike が遅れたら PR-SPEC-MAIL への M-1（案 A）の反映（照会の手段の確定）を W4 前半に延ばす。**このとき MAIL 依存の WP を見積もる（§6.1）** |
| W5 末（12/18） | **PR-SPEC-MAIL がマージ済みか。** staging で決済 → Ticket が通るか | PR-SPEC-MAIL が未達なら L3-1 の Provider 依存部分だけを後ろ倒しし、**§6.1 の手順で担当2の再配分と機能凍結日を再判定する**（W11 には余白がなく、吸収先にしない） |
| W6 末（12/25） | L1-5（Ticket / QR）まで通っているか | L2-7・L2-8 を後ろ倒しし、公開時期を再計算して所有者へ報告 |
| W9 末（1/15） | L3-4 と L1-4 の結合（決済系の照合）が通っているか | L3-6 の範囲を絞る前に UCR の要否を確認。Recovery の機能を削る場合は仕様 PR |
| W10 末（1/23） | G1〜G8・G10 が clean pass か | フリーズを延ばすか、公開を見送るかを所有者が判断 |

#### 6.1 PR-SPEC-MAIL が遅れたときの再判定（未確定。要判断: 運営者）

担当2の W6〜W9 は、MAIL 依存の WP（L3-1a、L3-1b、L3-2、L3-6 の通知部分、`API-ADM-REC-006`）に、MAIL 非依存の WP（W-6 管理画面、L3-4・L3-5 の決済系、スタッフ入場確認画面、Role 管理画面、L3-7）が続く。調整 C を発動すると、同じ週（W6〜W8）に担当1の L2-4・L2-5・L2-6 の API が加わる。**稼働時間と工数は未確認**なので、実行不可能とは断定せず、見積りが出るまで判定を保留する。

1. **早期の兆候を見る。** W3 末に spike の記録が出ない、W4 末に M-1（案 A）・M-5（案 A）・M-6（②）の詳細（spike の結果の PR-SPEC-MAIL への反映）が確定していない、W5 末に PR-SPEC-MAIL が未マージ、のいずれか。
2. **残工数を見積もる（W3 末、手順書 N-12 の実測と同時）。** 担当2の WP（L3-1a / 1b / 2 / 4 / 5 / 6、W-6）ごとの人日と、担当2の週ごとの実稼働を出す。調整 C を発動する場合は、L2-4 / 5 / 6 の API の人日を加える。
3. **再配分の順（遅延 1 週あたり）。**
   1. 担当2が待つ週に、**MAIL 非依存の WP を前倒す**（L3-4・L3-5 の決済系、W-6 の注文・返金・Ticket、スタッフ入場確認画面、Role 管理画面）。後ろの週に空きが生まれ、MAIL 依存の WP を後ろへ送れる。総量は変わらない。
   2. 調整 C の発動と MAIL 遅延が重なる場合は、**どちらを優先するかを運営者が決める**（担当2の W6〜W8 に両方は載せない）。
   3. それでも残工数が空きを超える場合、通知の範囲（L3-2 の event 種別、照合ジョブの種類）の縮小を検討する。**仕様の変更を伴うので UCR と仕様 PR が先**（`AGENTS.md §7`）。
4. **機能凍結日（1/23）の再判定。** 判定の入力は、(a) 見積りと稼働から、MAIL 依存の WP が 1/23 までに終わるか、(b) 終わらない分が凍結後（W11）に送られると G9・総合検証・本番環境構築・migration 予行と重なるか。次のいずれかを運営者が選ぶ: **凍結日を延ばす**、**通知の範囲を絞る（仕様 PR）**、**公開を見送る**。遅延が 1 週以内で (a) が満たせるなら凍結日を維持してよい、というのは**仮の目安**で、W3 末の見積りで置き換える。

**1 PR あたりの所要日数と往復回数**を W3 末に実測し、「レビューは 1〜2 往復」の前提から外れていれば PR の束ね方を見直す（手順書 N-12）。

---

### 7. リスク

| リスク | 影響 | 対応 |
|---|---|---|
| **ZeptoMail の冪等性・照会・Webhook が仕様の前提を満たさない**（本書 §1 の変更） | 通知の結果不明の扱い、仕様の大改訂 | W2〜W3 の spike で事実を確定。M-1 は案 A（再送せず、未解決は Review）に決定済み（2026-11-17。B は別の方針変更）。**Webhook は補助情報であり、購入の確定根拠にしない。** 通知の結果不明を解消する証拠としては使う（`SPEC-120 §28.3`） |
| ZeptoMail のアカウント審査・DNS 反映の待ち | Neon Auth の確認メール（W2）、G9 | W1 に申請。審査が通らない場合の代替手段を事前に決める（運営者） |
| ZeptoMail で日本の Data Center を選べない（公式の Data Hosting 表には JP があるが、メール送信で選べるかは未確認） | 受信者情報の国外送信 | **W1 のアカウント作成時に選べるかを確認して初回決定**（M-3）。選べない場合は、国外を許容するかを運営者が決め、プライバシーポリシーに反映（法務表示。W8） |
| 仕様 PR が 4 本重なり、担当1の W1〜W5 が重い | 実装の開始が遅れる | planner が下書きし、所有者が選択肢を決める形にする。優先順は §4 |
| **仕様だけの PR が既存の CI を落とす**（class 名・値を `SPEC-110 §56.1`・`SPEC-140 §68` が完全一致で照合） | PR-SPEC-MAIL がマージできない、または `dev` の CI が赤くなる | M-5（決定）: class ID `resend_webhook` と値を維持する。**仕様 PR を出す前に `pnpm test:unit` を回す**。class・値を変える場合は仕様と registry・テストを同じ PR に入れる |
| PR のレビュー待ち | 全体の遅延 | レビューは 1〜2 往復を前提にし、範囲を広げない。スタック PR は 1 段まで |
| Neon Auth の実挙動が仕様と合わない | 認証全体 | W1 から実機確認。差異は UCR（#47〜#49） |
| Stripe の本番審査 | 本番決済 | W1 に申請。テストモードで実装は進める |
| #42・#44・#45（Railway の外部事実。`SPEC-180 §17.2` のブロッカー）と #48・#49（Neon Auth。全 4 認証方式の互換性 gate）。#43・#47 は非ブロッカー | Production promotion をブロック | 担当2が W1〜W2 の staging で確認 |
| 担当2の後半（L3・管理画面・スタッフ画面）が重い。MAIL 遅延と調整 C が重なると W6〜W8 が詰まる | W6〜W10 が詰まる。**W11 に余白がないため凍結後に送れない** | 管理画面の規模を W2 までに見積る。調整 C の発動条件を W3 末で判定し、**§6.1 で再配分と機能凍結日を再判定する（要判断: 運営者）** |
| Windows 手元で DB・Redis のテストを実行できない | CI と手元の差 | CI（Linux）を正とし、未実行の検証を PR に明記 |

### 8. 本書の限界

- 週は目安で、**13 週が保てるかは再計算していない。** 担当者名・週あたりの稼働時間は未確認。
- ZeptoMail に関する記述は公式ドキュメントの読取りで、**実機での確認は spike の後**に更新する。
- Goods / Karaoke の Cart 経路（RELSCOPE の N-A）の作業量は未見積り。

---

<a id="runbook"></a>

## リリースに向けた手順書（運営者・担当1・担当2）

- 作成日: 2026-11-17（v2）
- 位置づけ: **仕様ではない**（正式仕様は `docs/specs/`。食い違ったら仕様が正）。[全体スケジュール](#schedule) の各作業を、**誰が・どの順で・何をもって完了とするか**に落とした手順書。
- 関連: [メール Provider の変更（Resend → ZeptoMail）](../release/mail-provider-zeptomail.md)
- 書かないもの: Secret の値、実在のメールアドレス、口座・本人確認情報、実際のドメイン名・会場名・価格。これらはリポジトリに置かない（`AGENTS.md §5`、`SPEC-180 §69`）。ドメインの例は `example.com`。

---

### 0. 共通ルール

#### 0.1 リポジトリの運用（承認済み: 2026-11-17）

| 項目           | 規則                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ブランチ       | mainはリリースブランチ、起点は常に最新の `origin/dev`。名前は `<種別>/<WP-ID 小文字>-<slug>`（例 `feat/l1-2c-entry-allocation-repo`、`fix/s0-0c-db-retry-55p03-http-errors`）。1 ブランチ = 1 PR、base は `dev`                                                                                                                                                                                                                                                                                   |
| スタック PR    | 1 段まで。`backend-foundation.yml` の `pull_request.branches` は `[dev, main]` なので、base がそれ以外（作業ブランチ）の PR は CI が動かない。前の PR のマージ後に base を `dev` へ付け替えて CI を通す                                                                                                                                                                                                                                                                                           |
| `dev` の取込み | `git merge origin/dev`。rebase と force-push は原則使わない。やむを得ない force-push は `--force-with-lease=<ref>:<SHA>` と 4 項目の説明、利用者の承認（`~/.claude/rules/git-force-push.md`）                                                                                                                                                                                                                                                                                                     |
| コミットの型   | C1 `test(...)`（失敗するテスト）→ C2 `feat(db)` migration → C3 repository → C4 `feat(api)` → C5 `chore(traceability)`。レビュー対応は追加コミット（amend しない）。末尾に指定の `Co-Authored-By` 行                                                                                                                                                                                                                                                                                               |
| PR の大きさ    | テストと生成物を除いて 600 行以内、Operation は 1 PR に 1〜3 本。migration の PR と、それを使うコードの PR は分ける                                                                                                                                                                                                                                                                                                                                                                               |
| 仕様の改訂     | **別の PR で先にマージ。** 実装 PR に `docs/specs/**` の変更を混ぜない。**注意:** 仕様と実装が既存テストで完全一致照合される項目（Rate Limit の class ID・値、`SPEC-110 §56.1`、`SPEC-140 §68`）は、仕様だけ先にマージすると CI が落ちる。PR-SPEC-MAIL では **class ID `resend_webhook` と値を変えない**（[mail-provider-zeptomail.md](../release/mail-provider-zeptomail.md) §3 の M-5、2026-11-17 決定）。今後これらを変える場合は、同じ PR（仕様のコミット → コードのコミット）で直し、運営者の承認を取る |
| GitHub 操作    | `gh` CLI で行い、`-R off-r39x/website`（現在の `origin`）を明示。旧名 `HayatoFukami/off-r39x` は GitHub が同じリポジトリへ転送しており（`gh repo view` で同一の `off-r39x/website` が返る）、`.claude/rules/github-cli.md` はまだ旧名で書かれている。新名の方が、転送の解除（旧名で別のリポジトリが作られた場合）の影響を受けない。ルールファイルの表記の更新は利用者が判断する。**PR・Issue の作成、コメント、マージは利用者の承認後**（`.claude/rules/github-cli.md`）                          |
| レビュー       | 1〜2 往復を前提にする。3 往復目に入ったら理由（範囲 / 仕様の曖昧さ / テスト不足）を記録する。仕様の解釈が割れたら PR を止めて UCR（`SPEC-000 §15.2` 形式）に切り出す                                                                                                                                                                                                                                                                                                                              |

#### 0.2 1 つの PR を作る手順（agent の回し方）

1. `git fetch` → `origin/dev` からブランチを作る。
2. **planner**: WP 計画書（`ref/planning/<日付>-<WP-ID>-<slug>.md`）を作る。→ **承認 G-a**（Rule ID、テスト方針、未決事項を利用者が確認）。
3. **tester**: 失敗するテストを先に作る（意図した理由で失敗することを確認）。
4. **coder**: 最小の準拠実装。仕様と食い違ったら止めて **G-d**（UCR 案）。
5. 検証（§0.3）。最初の gating failure と修正後の clean run を区別して記録（`DEV-TST-010`）。
6. **reviewer**: 計画書・仕様・diff だけを根拠にレビュー。指摘は担当別に戻す。クリティカル領域（購入・決済・Ticket・入場確認）は担当外の人が reviewer の結果を確認。
7. 完了報告（`SPEC-190 §39` の固定見出し）→ **G-b**（PR 作成の承認）→ CI → **G-c**（マージの承認）。
8. マージ後、`dev` で `pnpm validate:traceability` が通ることを確認して次へ。

> `.claude/agents/*.md` に「ソースが存在しない」という古い記述が残っている。agent を起動するプロンプトで `AGENTS.md` と WP 計画書を優先するよう指定する。

#### 0.3 検証コマンド（PR ごと、ルートから）

```sh
pnpm lint
pnpm typecheck
pnpm check:boundaries
pnpm validate:traceability
pnpm validate:migrations
pnpm test:unit
pnpm test:backend      # 実 PG17（TLS）と実 Redis が必要。未設定なら skip ではなく失敗
pnpm build:backend
pnpm secret-scan --build-dir dist --require-build
```

- Web を変える PR は `pnpm --filter @off-r39x/web typecheck` と `pnpm test:e2e`（直列。`127.0.0.1:3100` を専有）を追加する。
- **実行できない検証は「未実行・理由・公開への影響」を PR に書く。** 成功として扱わない。Windows の手元では Docker が使えず `test:backend` を流せない場合がある。**CI（Linux、`backend-foundation.yml`）を正とする。**
- テストの skip / quarantine、retries の追加、仕様違反の実装に合わせた期待値の書換えをしない。

---

### 1. 運営者（プロジェクト所有者）の手順

外部サービスの申請・契約・本人確認は**運営者本人**が行う。AI エージェントは申請フォームへの入力、決済情報・本人確認書類・パスワード・API キーを扱わない。値を受け取ってもリポジトリ・Issue・チャット・ログに書かない。全アカウントに 2 要素認証を設定し、2 人目の運営者をメンバーに追加する。

#### 1.1 W1（今週）にやること

| #   | 作業                                                                                                                                                       | 完了条件                       | 備考                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------- |
| O-1 | 運営主体・名義、公開する運営者情報、問い合わせ用の受信メール窓口を決める                                                                                   | 申請フォームの入力元が確定     | 全申請の前提。Stripe は名義で開設できる形が要る                                   |
| O-2 | 本番ドメインの取得、DNS を Cloudflare で管理                                                                                                               | ゾーンが有効                   | Web と API / Auth は同一親ドメイン配下（`SPEC-180 §10`）。wildcard DNS は作らない |
| O-3 | **ZeptoMail の申請**（§1.2）                                                                                                                               | アカウント作成・審査申請を提出 | **審査 2 営業日。ここが Neon Auth の確認メール（W2）の前提**                      |
| O-4 | **Stripe**: staging 用のテスト環境、本番アカウントの開設・審査申請                                                                                         | テストキー発行、審査申請を提出 | 支払方法はカードのみ（仮定）。審査の日数が読めないため最優先                      |
| O-5 | Cloudflare（Pages プロジェクト、Access）、Google OAuth（環境別 credential）、Neon・Railway・Better Stack・Healthchecks.io・GitHub Environment のアカウント | アカウントとメンバー           | 実機確認（Neon Auth、#42〜#45）の前提                                             |
| O-6 | 仕様 PR の決定: **D-2（RELSCOPE の R-1〜R-8）、D-3（SEED、IDM）**                                                                                          | 選択肢を選ぶ                   | planner の下書きを見て決める。RELSCOPE が最優先                                   |

#### 1.2 ZeptoMail の申請手順

画面名・要件は変わる可能性がある。**申請時点の公式案内を優先し、差異を記録する。** 詳細な根拠と未確認事項は [mail-provider-zeptomail.md](../release/mail-provider-zeptomail.md)。

1. **アカウントを作成する。** Data Center（地域）を選ぶ（M-3 の**初回決定。W1**）。公式の Data Hosting 表には JP（日本）が載っているが、ZeptoMail のメール送信で選べるか、画面で実際に選べるかは**未確認**。日本を選べるかを申請画面で確認し、選べない場合は、受信者情報が国外の Data Center を通ることを承知のうえで地域を決める（プライバシーポリシーに反映）。地域は後から変えられない可能性がある。**決定を記録する。**
2. **アカウントの審査を申請する**（Customer validation form）。用途は「本システムのトランザクションメール（購入確認、返金通知、認証メール）に限る」と書く。一括・宣伝メールは不可。審査は 2 営業日が目安。
3. **Agent を 4 つ作る**（名前は運営者が決める）。Token、SMTP password、Webhook の Authentication Key が Agent 単位のため、これで環境と用途を分離する。

   | Agent                | 用途                                       |
   | -------------------- | ------------------------------------------ |
   | production-business  | 本番の業務通知（API 送信、Webhook）        |
   | production-neon-auth | 本番の Neon Auth の確認メール（SMTP のみ） |
   | staging-business     | staging の業務通知                         |
   | staging-neon-auth    | staging の Neon Auth の確認メール          |

4. **送信ドメインを追加して認証する**（送信前に必須）。本番はサブドメイン（例 `mail.example.com`）を推奨。表示される **DKIM（TXT）と返送用の CNAME** を Cloudflare の DNS に登録する。SPF レコードは不要（CNAME が兼ねる）。DNS 反映に 24〜48 時間。**DNS を後から変更・削除すると送信が止まる**ので、レコードを台帳に記録して触らない。staging は別の送信元（別サブドメイン）にする。
5. **認証後に到達性を確認する**（Gmail・Outlook・携帯キャリア宛。合成の受信先を使う）。
6. **Secret を保管する。** 各 Agent の Send Mail Token、SMTP password、Webhook の Authentication Key は、**発行時に保管庫（運営者管理）へ移し、チャット・Issue・ログに貼らない。** 本番の Secret は Railway の Sealed Variables、Neon Auth 用の SMTP は Neon の保護設定へ（担当2が設定。値は運営者が直接入力）。
7. **担当2へ渡す情報（Secret でない識別子のみ）:** Agent 名、Data Center、送信ドメイン、`EMAIL_FROM` に使う送信元の形式、承認済みの非本番送信先の一覧（運営者のテスト用アドレス。リポジトリには書かない）。
8. **Railway への配置:** Webhook 用の Authentication Key は `api` のみ。`email-worker`・`reconciliation-worker` には送信 token（と、Logs API を使う場合の OAuth 値）だけを渡す。
9. **（Resend の DNS を入れていた場合のみ）** ZeptoMail の認証が通った後に Resend 側のレコードを撤去する。本計画では Resend の申請は未実施のため、通常は不要。
10. **Webhook の登録は 2 段階に分ける。**
    - **10a（spike 用。W2〜W3）:** 担当2が用意した**検証用受信先**（runbook §3.1 の S-0。業務 API とは別）を staging-business に登録し、Authentication Key を運営者が設定する（担当2は Verify で 200 を確認する）。spike（S-5・S-6）の間だけ使い、終わったら登録を削除する。
    - **10b（業務 API 用。W6 前後）:** API が staging で到達可能になり、PR-SPEC-MAIL がマージされた後に、`/api/v1/webhooks/<決定した path>` を staging-business に登録する。**登録の前に、Authentication Key を 10a とは別の新しい値へ入れ替える**（spike 用の鍵を無効にする）。
11. **クレジットを購入する**（審査通過後）。必要通数を見積る。有効期間は 6 か月、最初の 1 クレジット（10,000 通）は無料。**本番公開日から逆算して購入する。**

#### 1.3 以降の運営者の作業

| 時期 | 作業                                                                                                                                                                                                                          |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W2   | ZeptoMail の審査結果と DNS の反映を確認。**R-7、SEED、IDM を決定**。M1 の扱いは**決定済み**（schedule §2.1、案 A）                                                                                                            |
| W3   | spike の結果（M-SPK）を確認                                                                                                                                                                                                   |
| W4   | **M-1（案 A）、M-5（案 A）、M-6（②）は 2026-11-17 に決定済み**（PR-SPEC-MAIL に反映）。**M-3 は未確定**で、W1 の決定の確認と W1 の決定の確認と法務表示への反映（[mail-provider-zeptomail.md](../release/mail-provider-zeptomail.md) §3） |
| W5   | PR-SPEC-MAIL のレビュー・承認                                                                                                                                                                                                 |
| W8   | 法務表示（特定商取引法に基づく表記、利用規約、プライバシーポリシー）を確定。**専門家の確認を推奨。** 仕様と UI mock に画面がない（作業計画 O-10）ため、置き場所を決める                                                       |
| W11  | Stripe 本番審査の完了、本番の ZeptoMail Agent・ドメインを確認                                                                                                                                                                 |
| W12  | 本番の Secret の投入を承認。**`production-business` の Authentication Key（staging とは別の値）を `api` にのみ配置**                                                                                                          |
| W13  | **公開の承認**。本番 API のデプロイ後、公開の承認の前に、**`production-business` の Webhook を登録して受信を確認**（§4.3）                                                                                                    |

---

### 2. 担当1（バックエンド）の手順

詳細（PR ごとのコミット列、承認時の確認点）は担当1の手順書（WP 計画書の入力）にある。ここでは順序と完了条件を示す。**用語:** WP = 作業パッケージ、冪等性 = 同じ操作を 2 回送っても結果が 1 回分になること、hot concurrency（G10）= 同時に多数のリクエストを当てて過販売・二重使用が起きないことを実 PostgreSQL で確かめる試験。

#### 2.1 W1〜W2: 基盤と共通部品（S0）

| 順  | PR                            | 内容                                                                                                                       | 完了条件                                                           |
| --- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1   | **PR-S0-0c**                  | DB の lock timeout（`55P03`）を `SPEC-150` どおり retry。405 / 415 のエラーコード追加。`docs/backend-foundation.md` の更新 | CI 緑。既存テストの期待値を変えるのは `55P03` の行だけ             |
| 2   | PR-SPEC-RELSCOPE / SEED / IDM | 仕様 PR（§4 の順）。planner が下書きし、運営者が決定                                                                       | 仕様が Canonical Owner の本文に反映されてマージ                    |
| 3   | PR-S0-2                       | `packages/db` の schema / transactions の骨組みと採番ルール                                                                | `0001` と `schema-contract.json` が 1 文字も変わらない             |
| 4   | PR-S0-4                       | `audit_events`（`0002`）と writer                                                                                          | 実行時 role は INSERT のみ。UPDATE / DELETE が拒否される           |
| 5   | **PR-S0-1a / 1b**             | `api-contract` と `apps/api` のファイル分割（挙動不変）                                                                    | 既存テストが**修正なし**で通る。以降の PR が共通ファイルを触らない |
| 6   | PR-S0-3a〜3c                  | エラー封筒、ページング、冪等性の入力                                                                                       | 判定できないときは拒否（fail-closed）。内部情報がエラーに出ない    |
| 7   | PR-S0-5                       | 通知の enqueue と Review 起票の**型**                                                                                      | 担当2が型をレビューして合意                                        |
| 8   | PR-S0-3d                      | 冪等性の replay 記録（PR-SPEC-IDM のマージ後）                                                                             | 同じ key・別内容は `409`                                           |

#### 2.2 W2〜W4: 公開・販売系と Identity

> M1（W2 末）に公開 API の実接続を含めるか: **決定（2026-11-17、運営者承認）: 案 A**（M1 には含めず M2、W3 末。schedule §2.1）。PR-L2-2、L2-3、PR-SEED は W3 のままとする。

| 順  | PR                             | 内容                                                 | 完了条件                                                  |
| --- | ------------------------------ | ---------------------------------------------------- | --------------------------------------------------------- |
| 1   | PR-L2-2                        | 公開・販売系の 8 表（RELSCOPE のマージ後）           | 空の DB に順に適用できる。定員の CHECK がある             |
| 2   | PR-L2-3、PR-SEED               | 公開読取 API 6 本、初期データ（SEED のマージ後）     | 公開状態のものだけが返る                                  |
| 3   | PR-L2-1a / 1b / 1c             | Profile の参照・更新・作成、実 Neon の差異修正       | staging で 登録 → ログイン → `GET /api/v1/self/principal` |
| 4   | PR-GK-1〜3、PR-L1-1a / 1b / 1c | Goods / Karaoke の表、orders・決済・Ticket・通知の表 | **checkpoint 1: PR-L1-1a が W3 末に `dev` へ**            |

#### 2.3 W4〜W6: 購入・決済・Ticket（クリティカルパス）

| 順  | PR            | 内容                                                                                                            | 完了条件                                                                                   |
| --- | ------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | PR-L1-2a〜2e  | 購入の判定、在庫確保と注文作成、購入開始、注文参照・取消                                                        | **hot concurrency:** 定員を超えない。同一の Business Cause で重複しない                    |
| 2   | PR-L1-3a〜3d  | Stripe Checkout Session、Checkout Attempt、結果不明、`reconcileCheckoutAttempt()`                               | transaction の中で Stripe を呼ばない。結果不明で新しい key を作らない                      |
| 3   | PR-L1-4a〜4d  | Webhook 受信、**確定 transaction**（Order 確定 → Ticket 発行 → 通知 enqueue）、`reconcilePaymentConfirmation()` | 重複・順不同でも Ticket は 1 回分。署名不正は何も書かない。**M3: staging で決済 → Ticket** |
| 4   | PR-L1-5a〜5d  | QR 鍵、Ticket 参照、QR 表示、整合の読み出し                                                                     | DB に QR の平文がない。再読込みで token を作り直さない                                     |
| 5   | PR-L1-6a / 6b | 入場確認                                                                                                        | 同じ Ticket に並列でも成功は 1 回。権限確認が QR 評価より先                                |
| 6   | PR-L1-7a〜7d  | 全額返金、`refund.*` Webhook、`reconcileRefundResult()`                                                         | 二重返金なし。結果不明は read-only で照合。**checkpoint 2（W6 末）**                       |

担当2への受け渡し: `reconcile*` の引数・戻り値の型は PR-L1-3d のレビューで合意（合意前に担当2は L3-4 に入らない）。`releaseOrderResources()` の型は PR-L1-2e で合意。

#### 2.4 W6〜W9: 管理 API と観測性

| 順  | PR                    | 内容                                                      | 完了条件                                                                                                 |
| --- | --------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1   | PR-L2-4a / 4b         | Role 管理                                                 | 最後の管理者の解除を 2 人が同時に試みても 1 人は残る                                                     |
| 2   | PR-L2-7a / 7b         | 注文・Ticket の管理参照                                   | 固定 query、未知の query は `400`                                                                        |
| 3   | PR-L2-5a〜5d、PR-L2-6 | 公開情報・販売設定の管理（AI 主導）                       | 楽観ロック（`expected_updated_at`）、Audit が同じ transaction。調整 C を発動した場合は担当2が API も担当 |
| 4   | PR-GK-4 / 5           | Goods・Karaoke の公開読取                                 | 販売停止（`SUSPENDED`）のまま                                                                            |
| 5   | L2-8                  | Rate Limit の仕上げ、観測性（#42・#44・#45 の結果を反映） | **#42・#44・#45 は Production promotion をブロック**（`SPEC-180 §17.2`、`INF-RLS-008`）                  |

#### 2.5 W10〜W12: 検証

- G1〜G8・G10 を clean pass にする（最初の gating failure と修正後の clean run を記録）。
- staging 総合検証、セキュリティ確認、本番 promotion 判定（`SPEC-200 §39`）。G9 の Stripe 部分。

---

### 3. 担当2（フロントエンド + L3）の手順

#### 3.1 W1〜W2: 環境とデプロイ CI（L3-8）

| 順  | 作業                                                                                                                                                                                                                                    | 完了条件                                                                                               |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1   | Cloudflare Pages（staging / production、Direct Upload）、Railway（api、email-worker、reconciliation-worker、Redis）、Neon（staging）の枠を作る                                                                                          | staging にデプロイ可能                                                                                 |
| 2   | **#42〜#45 の外部事実の確認**（Railway ingress の forwarded header と `TRUSTED_PROXY_HOPS`、Redis の TLS・バージョン・`noeviction` / `maxmemory`）                                                                                      | **#42・#44・#45 は Production promotion をブロック**（#43 の TLS は非ブロッカー）。結果を Issue に記録 |
| 3   | デプロイ CI（`release-manifest.json`、migration 順序、Pages Direct Upload、artifact identity 検証）                                                                                                                                     | `SPEC-180 §45.1` の順序で staging に流せる                                                             |
| 4   | Cloudflare Access で staging と preview を保護（全到達経路を検証）。保護 header の実機確認（#31）                                                                                                                                       | 未ログインで全経路が遮断。production の公開ドメインは保護しない                                        |
| 5   | **Neon Auth の実機確認（ブラウザ側）**: 登録・ログイン・reset・Logout、Cookie、CSRF、Origin / CORS、Safari、4 認証方式。Issue #47〜#49                                                                                                  | 観測結果を記録。差異があれば担当1が UCR と中継の修正                                                   |
| 6   | **ZeptoMail staging の Agent を準備**し、Neon Auth の SMTP を設定（`neon neon-auth config email-provider update` または管理画面）。送信テスト                                                                                           | 確認メール・Email OTP・Magic Link が合成の受信先に届く（S-2）                                          |
| 7   | **S-0: Webhook の検証用受信先を準備**（業務 API とは別。使い捨ての HTTPS の受信口で、staging の Agent の Webhook にだけ登録する）。raw body と header を記録でき、個人情報を伏せて保存。公開インターネットから到達でき、HTTP 200 を返す | **Webhook の Verify（疎通確認）が 200 になる。** W2 末まで（S-5・S-6 の前提）                          |

#### 3.2 W2〜W3: ZeptoMail の技術確認（M-SPK）

staging の Agent と**合成の宛先**だけを使う。**Webhook の spike（S-5・S-6）は、W2 に用意する検証用受信先（S-0）にだけ登録し、業務 API には登録しない**（業務 API の受信口は W6 以降。運営者の手順 §1.2 の 10a / 10b）。結果は spike の記録（日付、環境、確認した値の範囲。Secret と実在のアドレスは書かない）にまとめ、**W3 末（12/4）に担当1へ渡す。** 確認項目と合格基準は [mail-provider-zeptomail.md §4](../release/mail-provider-zeptomail.md)（S-0〜S-9）。特に次の 3 点が判断を左右する。

1. **重複の抑止があるか**（同じ内容を 2 回送る。S-4）。
2. **Webhook の署名の仕組み**、Delivered event の payload、**鍵を入れ替えた直後の配信の署名**（S-5、S-6。M-6 の ② / ③ の判断材料）。
3. **Email logs API で `client_reference` / `request_id` を使って照会できるか**（公式資料に検索条件は明記。実環境の権限・遅延・結果の解釈を S-7 で確認）。

#### 3.3 W2〜W6: Web の接続

| 順  | WP   | 内容                                                                                          | 完了条件                                                                            |
| --- | ---- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1   | W-2  | API client（Hono RPC の型共有）と Auth port を実 API / Neon Auth に接続（非 mock の factory） | staging で登録 → ログイン。**fail-closed を維持**                                   |
| 2   | W-3  | 公開ページを実 API へ（**PR-L2-3・PR-SEED のマージ後。W3。schedule §2.1 の案 A（決定）**）    | 公開ページが実データ                                                                |
| 3   | W-4  | 購入導線（Cart → Checkout → 購入状況）                                                        | **Checkout の戻りを確定として扱わず**、状態を権威として読む（`PAY-BRW-002`、`003`） |
| 4   | W-5  | マイページ（Order / Ticket / QR 表示）                                                        | E2E（mock と実 API 向け）                                                           |
| 5   | L3-3 | スケジューラ基盤（15 秒 tick、advisory lock、due 判定、last-success metric）                  | drain 中は新 batch を開始しない                                                     |

mock と real は環境変数で切り替えられる状態を維持し、`e2e-ui-mock` を残す。

#### 3.4 W6〜W10: 通知・照合・管理画面・運用

| 順  | WP                                   | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 完了条件                                                                                                                             |
| --- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **L3-1a**（PR-SPEC-MAIL のマージ後） | `packages/providers/zeptomail` の新設（現行 `resend` は 169 行。`Idempotency-Key` 前提を外した再設計）、`packages/providers/resend` の撤去、`EmailRequest.key`・`EmailLookup` の見直し（M-1 の決定に従う）、`packages/config` の環境変数置換（`ZEPTOMAIL_*`、Authentication Key、Logs API を使うなら OAuth の 3 値）、secret-scan・tooling・traceability（map 6 件 + manifest 2 件）の追随、`SPEC-120 §40` の表の草案（担当1が採番）。詳細は [mail-provider-zeptomail.md](../release/mail-provider-zeptomail.md) §2.2〜2.3 | Provider の fault（timeout、5xx）を provider double で再現できる                                                                     |
| 2   | L3-1b                                | Email Worker（claim / lease 120 秒、リトライ、購入確認メール、`reconcileNotificationUnknownResult()`）                                                                                                                                                                                                                                                                                                                                                                                                          | Provider 呼出し中に DB transaction を開かない。`FOR UPDATE SKIP LOCKED`                                                              |
| 3   | L3-2                                 | Webhook 取込み（署名検証、dedupe）、通知の管理参照、`API-ADM-REC-006`                                                                                                                                                                                                                                                                                                                                                                                                                                           | raw body のまま署名を検証（URL decode するのは header の `s` だけ。S-6 の確認結果に従う）。同じ `webhook_request_id` を 1 回だけ処理 |
| 4   | W-6                                  | 管理画面（注文・Ticket・返金・公開情報・販売設定・Role・通知・Consistency Review）、スタッフ入場確認画面                                                                                                                                                                                                                                                                                                                                                                                                        | 管理者が操作できる（R5）。Capability に応じた表示                                                                                    |
| 5   | L3-4 / L3-5                          | 照合ジョブ（決済系、権利・整合系）                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | cadence を丸めない。advisory lock は最終防御ではない（担当1の repository 側が担保）                                                  |
| 6   | L3-6                                 | Consistency Review と Recovery の画面                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `recovery.exception.execute` を任意 SQL にしない                                                                                     |
| 7   | L3-7                                 | バックアップ（`backup-export`、R2、age 暗号化）、`audit-retention-purge`、`alert-canary`、restore リハーサル                                                                                                                                                                                                                                                                                                                                                                                                    | private identity を CI・Railway に置かない                                                                                           |
| 8   | W-7                                  | 実 API 向け E2E、Pages の本番設定、CSP・保護 header                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 該当 journey が通る                                                                                                                  |

調整 C（W3 末に PR-L1-1a が未マージなら L2-4・L2-5・L2-6 を担当2へ移す）の判定を、W3 末のチェックポイントで行う。

---

### 4. 結合・検証・リリース

#### 4.1 staging での確認項目（M3 以降、W5〜W11）

1. 登録 → 確認メール（ZeptoMail SMTP）→ ログイン → `GET /api/v1/self/principal`。
2. Entry 購入 → Stripe（テストモード）決済 → Ticket / QR 発行 → 購入確認メール → 入場確認。
3. 全額返金（管理画面）→ 返金通知。
4. 管理画面: 注文、Ticket、公開情報、販売設定、Role、Consistency Review の操作。
5. 障害系: Webhook の重複・順不同、結果不明（Checkout、返金、通知）の照合、Hold 失効時の Allocation 解放、Worker の drain と crash 復旧。

#### 4.2 品質ゲート

- **G1〜G8・G10:** merge と staging で必須 group が clean pass。**G9（Provider Contract Smoke）:** 非本番の Stripe と ZeptoMail の credential が使える時点で、保護された CI で実施。
- **Production promotion のブロッカー（`SPEC-180 §17.2`、`INF-RLS-008`）:** **#42・#44・#45**（Railway: forwarded header と `TRUSTED_PROXY_HOPS`、Redis の実バージョンと CI の Redis major の一致、`noeviction` / `maxmemory`）、**#48**（Neon Auth の provider-side 保護）、**#49**（Google OAuth callback の経路。全 4 認証方式の互換性 gate は Google を無効化しても省略できない）、Stripe の本番審査、法務表示。**#43（Redis の TLS）と #47（email の同値性）は非ブロッカーの追跡項目**（差分があれば正規化手順を拡張する）。
- 実行できない検証を成功として扱わない。

#### 4.3 本番公開の手順（`SPEC-180 §45.2`。順序は固定）

| 順      | 作業                                                                                                                                                                                                                                                                                                                                                                                          | 主な担当                      |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 1       | 同じ commit の staging の事前証跡を確認                                                                                                                                                                                                                                                                                                                                                       | 担当1                         |
| 2       | 本番 backup の新しさと復旧点を確認                                                                                                                                                                                                                                                                                                                                                            | 担当2                         |
| 3       | 本番の設定・Secret・環境 identity を dry validation                                                                                                                                                                                                                                                                                                                                           | 担当2                         |
| 4〜6    | migration lock を取得し、**expand-only の migration** を実行、schema readiness を確認                                                                                                                                                                                                                                                                                                         | 担当1（承認: 運営者）         |
| 7〜10   | Railway: API（同じ OCI digest）→ Email Worker → Reconciliation Worker。全 readiness が成功                                                                                                                                                                                                                                                                                                    | 担当2                         |
| 10 の後 | **`production-business` の Webhook を登録して確認する**（本番 URL `/api/v1/webhooks/<決定した path>`、購読 event、`api` にのみ配置した本番専用の Authentication Key）。Verify が 200 になることに加え、**本番の合成宛先へ送って署名検証済みの受信を確認する**（Verify 200 だけでは署名・event の処理を実証したことにならない。Delivered と Feedback loop は模擬送信ができず、実メールが要る） | 運営者（登録）・担当2（確認） |
| 11〜12  | 本番用 Web artifact を Access 保護の preview branch へ Direct Upload。静的配信・routing・header・Secret の非混入・output hash を検証                                                                                                                                                                                                                                                          | 担当2                         |
| 13      | **運営者の承認後**、検査済みの同一 output を production branch へ Direct Upload（deployment ID と hash を記録）                                                                                                                                                                                                                                                                               | 担当2                         |
| 14〜16  | post-deploy smoke、**観察 10 分**、Critical・High の alert・readiness 失敗・schema 不一致がなければ release accepted                                                                                                                                                                                                                                                                          | 担当1・担当2                  |
| 追加    | 少額の実決済と返金で疎通を確認（Stripe 本番）                                                                                                                                                                                                                                                                                                                                                 | 運営者・担当1                 |

- **Web を先に切り替えて新 API の契約だけを要求しない**（`INF-DEP-003`）。destructive な contract migration は同じ cutover に含めない（`INF-DEP-004`）。
- ロールバックは `SPEC-180 §48〜§51`。**Provider の副作用（Stripe の決済・返金、ZeptoMail の受理、入場確認）は「なかったこと」にしない。**現在の Provider の状態と照合する。

#### 4.4 リリース可否チェックリスト

- [ ] 仕様 PR（RELSCOPE、SEED、IDM、MAIL）がマージ済み
- [ ] G1〜G8・G10 が clean pass、G9 が実施済み
- [ ] **#42・#44・#45・#48・#49** の外部事実を確認し、全 4 認証方式の互換性 gate を満たす（Production promotion の条件。#43・#47 は非ブロッカーの追跡項目）
- [ ] Stripe の本番審査が完了。ZeptoMail の本番 Agent・本番ドメインが Verified。Resend は撤去済みで、本番の設定に残っていない
- [ ] 業務キーと Neon Auth 用の SMTP が別の Agent
- [ ] **`production-business` の Webhook（本番 URL、購読 event、本番専用の Authentication Key）を登録し、Verify に加えて署名検証済みの受信を確認済み**（staging の登録では本番をカバーできない。§4.3）
- [ ] バックアップと restore リハーサルを実施
- [ ] 法務表示が公開できる状態
- [ ] 管理者の初期 Role の付与手順が確定（`SPEC-150 §20` の bootstrap）
- [ ] 本番 Secret が Sealed Variables にあり、リポジトリ・ログ・build 出力に実値がない（`secret-scan --require-build`）
- [ ] ロールバックの対象（Pages の deployment、Railway の digest）を識別できる

---

### 5. 記録するもの（運営者・担当2）

Secret でない識別子は、起動時の環境 identity 検証（`EXPECTED_*`）と運用の台帳に使う。**実値の台帳は保管庫に置き、リポジトリには書かない。**

| 項目                        | 内容                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| ZeptoMail                   | Data Center、Agent 名と用途、送信ドメイン、DNS レコードの台帳（DKIM・CNAME）、認証完了日、審査の提出日・完了日、クレジットの購入日と期限 |
| Stripe                      | 環境ごとのアカウント、Webhook の endpoint、API バージョン、本番審査の提出日・完了日                                                      |
| ドメイン                    | ホスト名の一覧（Web、API / Auth、staging）、更新期限                                                                                     |
| Cloudflare / Railway / Neon | プロジェクト名と ID、Access の対象、保護の検証結果                                                                                       |
| 決定                        | D-2、D-3、R-7、M-1〜M-6 の決定日と選択                                                                                                   |

---

<a id="owner1"></a>

## 担当1（バックエンド）作業手順書 — コミット / PR 粒度版

Revision history:
- v1 2026-11-13: 初版。親計画書 `20261112-backend-work-plan-plan-b.md`（以下「親計画書」）の担当1の WP を、PR 単位・コミット単位まで分解した。
- v2 2026-11-13: 利用者の決定を反映。(1) A-2 を確定（S0-5 は型だけ、表は L1-1 の直後）。(2) A-3（冪等性の保存先）と A-4（初期データ）を UCR とし、仕様 PR 2 本（PR-SPEC-IDM、PR-SPEC-SEED）と後続の実装 PR（PR-S0-3d、PR-SEED）を計画に追加。(3) A-1 は別文書 `20261113-goods-karaoke-minimal-in-scope.md` の案を検討中とし、参照を追加。(4) レビューは 1〜2 往復を前提にする（#41・#46 は例外）。N-2・N-3・N-4・N-12 を更新。
- v4 2026-11-17: **メール Provider を ZeptoMail に変更**（利用者の決定）。仕様 PR を 4 本目（PR-SPEC-MAIL）に追加し、M-RL（Rate Limit class の改名）を追加。#41・#46 のマージ済みと、PR-S0-0c が再実装であること（実装ブランチが存在しない）を反映。N-14 を追加。
- v3 2026-11-13: 利用者が A-1 を決定（**Goods / Karaoke は簡易スコープ内**: 表は全 12 表を仕様どおり作り、API は公開読取と購入可否の照会だけ、販売は停止状態）。migration の並びを全 9 本に置き換え、PR-GK-1〜PR-GK-6 を PR 一覧に追加、PR-L2-2・PR-L1-1a〜1c・PR-L1-2a・2b・2d・PR-L1-4b・PR-SEED を更新。N-1・N-10 を決定済みにした。各 PR-GK のコミット列は別文書 `20261113-goods-karaoke-minimal-in-scope.md` の §4.2 を正とする。
- v5 2026-11-29: 利用者の決定（PR-L1-2d の G-d・G-a）を反映。**L1-2 の購入開始を分割**: PR-L1-2d は購入の primitive と `API-PUR-ENTRY-001` だけを mount し、`API-PUR-CART-001` は Goods の在庫確保（PR-L1-2c-2）の後の PR-L1-2d-2 で mount する。v3 の「PR-L1-2d は `GOODS` を含む Cart を不成立として返す」を削除した（`UCR-RELSCOPE-001` の 2026-11-18 の決定と食い違っていたため）。PR-L1-3c の行に購入開始の配線の仕方を追記した。

> **この文書の位置づけ**
> - 親計画書の「担当1（バックエンド）の WP」と「S0」を、**どの順で・どの PR に分けて・1 つの PR をどんなコミット列で作るか**まで具体化したもの。親計画書を置き換えない。
> - 各 WP の着手時に作る **WP 単位の作業計画書**（planner が作る。Rule ID と TC ID をそこで確定する）の入力になる。この文書は WP 計画書の代わりにもならない。
> - 実装は AI エージェント（planner → tester → coder → reviewer）が行う。**利用者が内容を理解して承認できること**を目的に、専門用語には §0.2 の用語解説と、各 WP の「これは何をする作業か」を付けた。
> - `ref/` は `.gitignore` 対象。コミットされない。Secret・実在のメールアドレスは書かない。
> - 仕様の文言は書き写さず、章番号と Rule ID で参照する。**仕様と本書が食い違ったら仕様が正**。

---

### 0. 最初に読むところ

#### 0.1 決定済みのことと、残る判断（v2）

| # | 内容 | 状態 |
|---|---|---|
| A-1 | `order_items` などが Karaoke / Goods の表を外部キーで参照している（`SPEC-100 §17`、`§25`、`§42`、`§43`） | **決定（v3）: 簡易スコープ内。** Karaoke / Goods の全 12 表を仕様どおり作り、公開読取 API 6 本と購入可否の照会だけを出す。販売は `SUSPENDED`（停止）で固定し、購入・予約・入場・受け渡し・管理は出さない。定義と作業量は別文書 `20261113-goods-karaoke-minimal-in-scope.md`。**仕様 PR（PR-SPEC-RELSCOPE）のマージが、Karaoke / Goods に関わる実装 PR の前提**（別文書 §3 の R-1〜R-8 を利用者が決める） |
| A-2 | S0-5 の表は S0 の時点で作れない。型だけ先に決め、表は L1-1 の直後に作る | **決定（提案どおり）。** 本書の順序（PR-S0-5 → PR-L1-1b → PR-L1-1c）で進める |
| A-3 | Transport Idempotency（HTTP 再送の相関）の保存先が仕様にない | **決定: UCR にする。** 仕様 PR「PR-SPEC-IDM」を W1 に出し、マージ後に PR-S0-3d で保存を実装する |
| A-4 | Event と Entry Offering の最初の 1 行を作る方法が仕様にない | **決定: UCR にする。** 仕様 PR「PR-SPEC-SEED」を W1 に出し、マージ後に PR-SEED で実装する |
| A-5 | 親計画書でどの WP にも入っていない作業（`API-ADM-TQR-001`、初期 Administrator の bootstrap ほか） | 未決。§Open issues N-5 の割当案。W6 までに判断 |
| A-6 | ブランチ・コミット・PR の運用規約（§1） | 未決。S0 着手前に承認が要る |
| — | レビューの往復回数 | **決定: 1〜2 往復を前提にする。** #41・#46 は特別なケースとして扱う（§1.3） |

#### 0.2 用語解説

| 用語 | 意味 |
|---|---|
| WP（作業パッケージ） | 親計画書が定めた作業のまとまり（S0-1、L1-2 など）。本書は 1 つの WP を 1〜5 本の PR に分ける |
| PR（Pull Request） | ブランチの変更を `dev` へ取り込む依頼。GitHub 上でレビューし、CI（自動検証）が通ってからマージする |
| コミット | 変更の最小の記録単位。本書は「1 コミット = レビューで 1 つの意図として読める変更」にする |
| スタック PR | 前の PR がまだマージされていないとき、その PR のブランチを土台に次の PR を作ること。#41 → #46 が実例 |
| migration | DB の表・制約を作る / 変える SQL ファイル（`packages/db/migrations/NNNN_*.sql`）。番号順に 1 回だけ適用される |
| DDL | 表や制約の定義を書く SQL（`CREATE TABLE` など）。本リポジトリでは手書き SQL が正（`SPEC-100 §57`） |
| 外部キー（FK） | 「この列の値は、別の表に実在する行を指す」ことを DB が保証する制約。**親の表が先に存在しないと作れない** |
| CHECK / UNIQUE 制約 | CHECK は「行の値が条件を満たす」、UNIQUE は「同じ値の行が 2 つない」ことを DB が保証する制約。アプリのバグがあっても最後に DB が止める |
| partial unique index | 「条件に合う行の中でだけ重複を禁止する」索引。例: 1 つの注文に**有効な**決済は 1 件まで |
| transaction | 複数の DB 更新を「全部成功 / 全部取消」のどちらかにする単位 |
| row lock（`FOR UPDATE`） | transaction の間、その行を他の処理が同時に書き換えないよう押さえること。在庫の過販売防止に使う |
| lock 順序 | 複数の行を押さえる順番。処理ごとに順番が違うと互いに待ち合って止まる（deadlock）ため、仕様が順番を固定している（`SPEC-100 §47`） |
| advisory lock | 行ではなく「名前」に対して取る lock。例: Administrator 全体の人数を変える操作を 1 つずつにする |
| 冪等性（べきとうせい） | 同じ操作を 2 回送っても結果が 1 回分になる性質。通信が切れて再送されても二重注文にならない |
| Transport Idempotency Key | ブラウザが再送を知らせるための HTTP ヘッダ `Idempotency-Key`。**補助**であり、これだけに頼らない |
| Business Cause（Domain 冪等性） | 「この注文の、この決済試行」のような業務上の原因を表すキー。DB の UNIQUE 制約で二重実行を止める**本命**の仕組み |
| Webhook | Stripe などの外部サービスが、決済完了などの出来事をこちらの API へ通知してくる HTTP リクエスト |
| 署名検証 | Webhook が本当に Stripe から来たものかを、共有秘密で確かめること。失敗したら何も更新しない |
| 結果不明（Unknown） | 外部サービスへ依頼したが応答が返らず、成功か失敗か分からない状態。**同じキーで問い合わせ直す**。新しい依頼を出し直さない（blind retry の禁止） |
| 照合（reconcile） | 結果不明や取りこぼしを、あとから外部サービスの正の情報と突き合わせて確定させる処理 |
| Consistency Review | 自動では直せない不整合を、人が確認する案件として記録する仕組み |
| handler / service / repository | API の 3 層。handler は入力の検証と応答、service は業務ルールと transaction の組立て、repository は SQL と lock（`SPEC-110 §58〜§60`） |
| Zod schema | 入力・出力の形を実行時に検証する定義。API 契約の正 |
| Capability | 「注文を参照できる」などの権限の単位。Role（STAFF / ADMINISTRATOR）から決まる |
| fail-closed | 判定できないときは**拒否**する設計。認証基盤が落ちたら通すのではなく止める |
| 楽観ロック（`expected_updated_at`） | 「自分が見た時点から誰も更新していなければ更新する」方式。管理画面で 2 人が同時に編集したとき、後の人を `409` にする |
| hot concurrency（G10） | 同じ資源に同時に多数のリクエストを当て、過販売や二重使用が起きないことを実 PostgreSQL で確かめる試験 |
| provider double | テスト用の Stripe / ZeptoMail の代役。タイムアウトや重複通知を意図的に起こせる |
| expand 互換 | 旧コードが動いたままでも適用できる DB 変更（列の追加など）。deploy は「migration → コード」の順なので必要 |
| UCR | 仕様変更要求（`SPEC-000 §15.2`）。仕様書の本文に取り込まれるまで実装の根拠にならない |
| traceability | 「どの Rule ID を、どのコードとどのテストが満たすか」の対応表。`traceability/rule-code-map.json` と `tests/traceability/test-manifest.json` |
| TC ID | テストケースの ID（`TC-...`）。manifest に登録する |

---

### Task scope

#### 要求

親計画書に記載の**担当1のタスク**（S0-0〜S0-6、L2-1（API 側）、L2-2、L2-3、L1-1〜L1-7、L2-4〜L2-8、照合用 repository 関数）を、コミット粒度と PR を意識した作業手順書にする。利用者が作業内容を理解して承認できる具体性にし、専門用語に解説を付ける。

#### 変更対象

この文書自体は `ref/planning/` の 1 ファイルのみ。手順が対象にするコードは親計画書の「変更対象（担当1）」と同じ: `apps/api/**`、`packages/api-contract`、`packages/db`、`packages/application`、`packages/auth`、`packages/security`、`packages/providers/stripe`、`packages/config`（API 設定）、`packages/domain`、`tests/**`（担当 WP 分）、`traceability/**`。

#### 受入条件

- 担当1の全 WP について、PR の分け方・順序・依存・各 PR のコミット列・完了条件・承認時の確認点が書かれている。
- 親計画書・仕様と食い違う点、未確定の点が §Open issues に挙がっている。
- WP 計画書を作る planner が、本書を入力にして着手できる。

#### 非対象

- 担当2の WP（Web、L3、環境、デプロイ CI）。担当2との受け渡し点だけ書く。
- 各 WP の Rule ID・TC ID の確定、テストケースの列挙（WP 計画書で行う）。
- スケジュールの再見積り。週は親計画書の目安をそのまま使う（W1 = 11/16 週）。
- 仕様の変更。本書は UCR 候補を挙げるだけで、仕様を決めない。

---

### Change classification

WP ごとの分類と最低限の検証は親計画書の §Change classification のとおり（`SPEC-190 §33`）。本書で PR を分けたことによる注意点だけ示す。

- **migration だけの PR** は「Database schema / migration」。実 PG17 の migration テストと制約テストが必須。
- **route を足す PR** は「API contract」に加え、認可があれば「Security-sensitive」、Rate Limit の class 割当があれば「Rate limit」を合算する（`SPEC-110 §56.1`。割当漏れは禁止事項）。
- **純粋な構成変更の PR**（S0-1、S0-2）も「API contract / Database」の検証を省かない。挙動が変わらないことをテストで示す。
- Infrastructure（`.github/workflows/**`、`infra/**`）は担当1の PR に混ぜない。

---

### Canonical owners read

本書の作成で実際に読んだ範囲（2026-11-13、ブランチ `docs/spec-shared-rate-limit`、HEAD `37b6e1d`）。

| 仕様 | 読んだ章 |
|---|---|
| `SPEC-110` | §12〜§25（ページング、route 構成、冪等性入力、エラー封筒、認証順序、Profile）、§26 の表、§28〜§33（購入・Checkout・Webhook・Ticket/QR）、§36〜§37、§44〜§46 冒頭、§48〜§48.1、§52、§56.1 の表、§57〜§60 |
| `SPEC-100` | §13〜§26（表定義）、§42〜§44、§46〜§49（isolation、lock 順序、transaction 一覧）、§55〜§61（ファイル構成、SQL-only DDL、採番、expand） |
| `SPEC-160` | §33〜§37（`app.audit_events`、同一 transaction の要件、必須 Audit 操作） |
| `SPEC-190` | §32〜§39（test-first、変更分類、処理順序、自己検証、完了報告） |
| `SPEC-070` | §15（Stripe Event set）と見出し一覧 |
| `SPEC-150` | §11（retry 表）と見出し一覧 |
| `SPEC-080`、`SPEC-170` | 見出し一覧のみ |

**未読で、WP 計画時に必読のもの:** `SPEC-030`（状態遷移）、`SPEC-060`（Capability）、`SPEC-070` 本文、`SPEC-080` 本文、`SPEC-120`（通知。`notification_requests` に列を足しているか）、`SPEC-130`、`SPEC-140`、`SPEC-150` 本文、`SPEC-170` の該当節、`SPEC-180`（Secret の種類）。本書の PR 分割は見出しと API 定義から組んでおり、これらの本文で変わりうる。

---

### Rule IDs

本書で実際に確認し、PR の切り方に効いているもの。WP 計画書で具体 ID まで広げる。

| Rule ID | 内容（要約） | 効く PR |
|---|---|---|
| `API-QRY-001`〜`004` | list の query は固定 schema、未知の parameter は `400`、cursor は opaque | PR-S0-3b、L2-4、L2-5、L2-7 |
| `API-IDM-001`、`002` | Transport Key が失われても Domain 側で二重を防ぐ。Key だけを唯一の冪等性にしない | PR-S0-3c、L1-2、L1-3、L1-7 |
| `SPEC-110 §24`、`§24.1` | 認可の 9 手順と、Rate Limit を挟む 3 つの位置 | route を足す全 PR |
| `DB-AUTH-001`、`002` | Profile は `INSERT ... ON CONFLICT` で 1 行に収束。Role は DB の表が正 | PR-L2-1b、L2-4 |
| `DB-SAL-001`、`002` | 公開 query は `PUBLISHED` のみ。Logo の URL は外部 HTTPS のみ | L2-3、L2-5 |
| `DB-ORD-001`〜`004` | 注文の金額・通貨・目的は作成後に変えない。明細の構成を transaction で検証 | L1-1、L1-2 |
| `DB-ENT-001`〜`003` | Allocation は後戻りしない。counter は Allocation と同じ transaction で更新 | L1-2、L1-4 |
| `DB-PAY-001`〜`007` | 同じ試行は同じ Stripe idempotency key。有効な決済は注文あたり 1 件。Receipt と業務効果は同じ commit | L1-3、L1-4、L1-7 |
| `DB-TQR-001`〜`006` | Ticket は ordinal で再利用。QR の平文を DB に保存しない。Check-in は Ticket 更新と同じ transaction | L1-4、L1-5、L1-6 |
| `DB-TXN-001`〜`005` | 単一 transaction で all-or-nothing。Stripe 呼出しを transaction に含めない。commit 後の応答喪失は既存結果を返す | L1-2〜L1-7 |
| `DB-MIG-002`〜`005` | Drizzle と SQL で制約を二重に作らない。履歴を失う migration を入れない。rollback は forward-fix | migration の全 PR |
| `DB-XFN-001`〜`003` | 通知は同じ `business_cause_key` の行を更新。Review Case は `dedupe_key` で重複させない | PR-L1-1c、L1-4 |
| `OBS-AUD-004`〜`009` | Audit は追記のみ。高リスク操作は業務更新と同じ transaction。外部呼出しを伴う操作は前後 2 回記録 | PR-S0-4、L1-6、L1-7、L2-4〜L2-6 |
| `PAY-WHK-001`、`002`、`013` | 未購読 Event で状態を変えない。終端後の支払成功は Review | L1-4 |
| `PAY-CHK-013`、`PAY-FLR-003`、`004` | 解放済みの注文を支払待ちへ戻さない。失効は未払を確認してから | PR-L1-2e、L1-4 |
| `REL-RTY-005`、`SPEC-150 §11` | retry の回数と間隔。Refund の結果不明は read-only で照合 | L1-3、L1-4、L1-7 |
| `DEV-TST-001`〜`010`、`DEV-TRC-001`〜`003`、`DEV-GEN-005`〜`009`、`DEV-AI-001`〜`005` | test-first、traceability、仕様を黙って変えない、完了報告 | 全 PR |

---

### Existing code / test / traceability

親計画書の現状表に対する**差分と追加の確認**（2026-11-13）。

| 項目 | 確認した内容 |
|---|---|
| Open PR | #41（base `dev`）、#46（base `docs/spec-shared-rate-limit`）とも **`CHANGES_REQUESTED`**。#41 は第 6 回レビュー対応のコミット（`37b6e1d`）まで push 済み |
| #46 の変更範囲 | 60 ファイル、+12,635 行（仕様を除く）。`packages/security/src/rate-limit/**`、`packages/rate-limit-redis/**`、`apps/api` のテスト、`tests/traceability/test-manifest.json`（+3,552 行）、`traceability/rule-code-map.json`（+794 行）、`scripts/check-import-boundaries.mts` ほか。**`packages/db` には触れていない** |
| lock timeout（55P03）の仕様 | PR #40 が `dev` にマージ済み（`SPEC-100 §46` に `55P03` が retry 対象として入っている）。親計画書の O-6 の仕様側は解消 |
| lock timeout の実装 | ブランチ `fix/db-retry-55p03-http-errors`（`248ce69`、`f01aa6b`）に実装とテストがあるが、**PR が存在しない**。`dev` に未取込み |
| ローカルの `dev` | `06bb158` で止まっており `origin/dev`（`a26fc53`）より古い。作業前に同期が要る |
| `apps/api/src/api/` | `app.ts`（394 行）、`auth-proxy.ts`（286 行）、`middleware/json.ts`、`schemas/common.ts`（2 行）。`routes/`、`services/`、`repositories/`、`rpc.ts` は**該当なし** |
| `packages/api-contract/src/index.ts` | 62 行の 1 ファイル。エラー封筒の `details` は `z.null()` 固定（検証エラーの詳細や `item_failures` を返せない）。現行ブランチのエラーコード表には `RATE_LIMIT_EXCEEDED`・`METHOD_NOT_ALLOWED`・`UNSUPPORTED_MEDIA_TYPE` がない（#46 と上記ブランチで入る想定。**マージ後に要確認**） |
| `packages/db` | migration は `0001_foundation.sql` のみ（`business_profiles`、`role_assignments`。`SPEC-100 §14` の列・制約と一致していることを目視で確認）。`src/schema/profiles.ts` のみ。`src/transactions/` は該当なし |
| migration の不変性 | `packages/db/src/migrations.ts` が各ファイルの SHA-256 を記録・照合する。**`dev` にマージした migration ファイルは 1 文字も変えられない**（修正は新しい番号のファイルで行う） |
| `validate:migrations` | 番号の重複、`DROP` / `TRUNCATE` / `DELETE FROM`、`neon_auth` への DDL、危険な role 定義を検出する。SQL の構文解析はしない |
| Capability | `packages/auth/src/index.ts` に 23 個定義済み（`purchase.start`、`entry_checkin.execute`、`recovery.exception.execute` など） |
| テストの置き場所 | `tests/{unit,api,db,integration,security}`、`tests/harness/{db,providers,browser}`。既存の backend テストは `foundation-*.test.ts` |
| CI | `backend-foundation.yml` は **`dev` / `main` 向けの PR でだけ**動く。スタック PR（base が別ブランチ）では動かない |
| planner などの agent 定義 | `.claude/agents/planner.md` に「Hono API、DB…は未実装なので存在を仮定せず」という**古い記述**が残る。agent を起動するときは `AGENTS.md` と本書を優先するようプロンプトで指定する |

---

### Implementation boundary

親計画書の §Implementation boundary（所有ルール、依存方向、採用しないもの）をそのまま守る。PR を切るうえで追加する規則は次のとおり。

- **migration は 1 PR に 1 ファイル。** 表群ごとに分ける。採番は担当1が `dev` へのマージ順で確定する（PR 作成時の番号は仮。マージ直前に `dev` の最新番号 + 1 へ合わせる）。
- **`dev` にマージ済みの migration ファイルは編集しない。** 誤りは新しい migration で直す（`DB-MIG-005`）。
- **route の登録は 1 行の追加にする。** S0-1 のあと、`app.ts` を各 PR が大きく触らない。
- **未完成の route を登録しない。** 特に Stripe Webhook は、確定 transaction まで揃う PR で初めて登録する。
- **外部呼出し（Stripe）は必ず transaction の外。** 「transaction A → Stripe → transaction B」の 3 段を service が組み、repository 関数は 1 つの transaction だけを持つ。
- **repository 関数は業務の名前を持つ**（`acquireEntryAllocationAndCreateOrder()` など、`SPEC-110 §60`）。`save(entity)` を作らない。
- **テスト用の代役・fault 注入は `tests/harness`、`tests/fixtures` に置く。** 本番コードに test-only の分岐や endpoint を入れない。

---

### 1. ブランチ・コミット・PR の運用規約（承認事項 A-6）

`SPEC-190` は workflow の範囲をリポジトリ側で決めてよいとしている（`DEV-AI-003`）。既存の履歴（`feat(web): ...`、`docs(specs): ...`、`test(db): ...`、`fix(backend): ...`、レビュー対応は追加コミット）に合わせた案である。

#### 1.1 ブランチ

- 起点は常に最新の `origin/dev`。名前は `<種別>/<WP-ID 小文字>-<slug>`（例: `feat/l1-2c-entry-allocation-repo`、`refactor/s0-1b-api-route-modules`、`docs/spec-ucr-relscope-001`）。
- 1 ブランチ = 1 PR。base は `dev`。
- **スタック PR は 1 段まで。** 前の PR のレビュー待ちで次へ進むときだけ使う。スタック中は CI が動かないため、前の PR がマージされたら base を `dev` に付け替えて CI を通してからレビューを依頼する。
- `dev` の取込みは **`git merge origin/dev`**（マージコミット）で行う。rebase は履歴の書き換えと force-push を伴うので原則使わない。やむを得ず force-push する場合は `~/.claude/rules/git-force-push.md` の手順（`--force-with-lease=<ref>:<SHA>`、4 項目の説明、利用者の承認）に従う。

#### 1.2 コミットの型

機能を足す PR は、原則として次の順のコミット列にする。**1 コミットが 1 つの意図**になり、レビューで「テストが先にあり、実装がそれを満たした」ことを追える。

| 順 | 種別と例 | 中身 | 作る agent |
|---|---|---|---|
| C1 | `test(<領域>): <何を検証するか>（失敗する状態）` | 失敗するテストと `test-manifest.json` の TC 登録。fixture・provider double の追加 | tester |
| C2 | `feat(db): add <表群> migration (NNNN)` | migration SQL と `schema-contract.json`。**migration がある PR だけ** | coder |
| C3 | `feat(db): <repository 関数名>` | Drizzle schema、repository / transaction 関数 | coder |
| C4 | `feat(api): <Operation ID> <要約>` | Zod schema（`api-contract`）、service、route、route 登録、Rate Limit class の割当 | coder |
| C5 | `chore(traceability): map <Rule ID 群> to <WP>` | `rule-code-map.json` の追加 | coder |
| C6〜 | `fix(<領域>): PR #NN レビュー指摘（<要点>）への対応` | reviewer / 人のレビュー指摘への対応。**amend せず追加コミット** | coder / tester |

- C1 の時点ではテストが失敗する。CI は PR の先頭コミットだけを評価するので問題ない。C1 を分けるのは `DEV-TST-001`・`002`（test-first）の証拠を履歴に残すため。
- 構成変更だけの PR（S0-1、S0-2）は C1 を「現在の挙動を固定するテスト」にし、以降を `refactor(...)` にする。
- 仕様改訂は**別 PR・先行マージ**（`AGENTS.md §6`、`DEV-GEN-009`）。実装 PR に `docs/specs/**` の変更を入れない。
- コミットメッセージの末尾には、セッションで指定された `Co-Authored-By` 行を付ける。
- `--no-verify` などでフックを飛ばさない。

#### 1.3 PR の大きさと本文

- 目安は「テスト・生成物（manifest、`schema-contract.json`、lockfile）を除いて **600 行以内**、Operation は 1 PR に 1〜3 本」。超えるなら分ける。管理 CRUD（L2-5）は資源ごとに分ける。
- **migration の PR と、それを使うコードの PR を分ける。** deploy は migration が先（`SPEC-180 §45.1`）なので、migration 単体で旧コードと両立する（expand 互換）ことを PR 単位で確かめられる。
- PR 本文は次の順で書く。
  1. 「この PR は何をするか」を 3 行以内の平易な日本語で。
  2. `SPEC-190 §39` の固定見出し（Changed scope 〜 Verification exceptions）。
  3. `SPEC-190 §38` の自己レビュー 10 問への yes / no。
  4. **承認者に見てほしい点**（本書の各 PR の「承認時の確認点」を写す）。
  5. 実行できなかった検証と理由、公開への影響。
- PR の作成・コメント・マージは `gh` CLI で行い、**いずれも利用者の承認後**に実行する（`.claude/rules/github-cli.md`）。
- **レビューは 1〜2 往復で終える前提**で計画する（#41・#46 の 6 往復は、仕様の新設と 12,000 行超の実装が重なった特別なケースとして扱う）。この前提を保つために次を守る。
  - PR を作る前に reviewer agent の指摘を解消しておく（人のレビューに未解決の指摘を持ち込まない）。
  - 1 PR の範囲を本書の単位から広げない。レビュー中に見つかった範囲外の改善は、別の Issue か後続 PR にする。
  - 仕様の解釈が割れたら、その PR のレビューで議論を続けず、UCR（G-d）に切り出して PR を止める。
  - 3 往復目に入った PR は、理由（範囲が大きい / 仕様が曖昧 / テストが不足）を記録し、同じ理由が続くなら PR の切り方を見直す。

#### 1.4 利用者の承認ポイント（1 WP あたり）

| # | 時点 | 利用者が見るもの | 承認しないと進まないもの |
|---|---|---|---|
| G-a | WP 着手時 | WP 計画書（Rule ID、テスト方針、Open issues） | tester の起動 |
| G-b | 実装・検証・reviewer 完了後 | 完了報告（`§39`）、reviewer の指摘と対応、diff | PR の作成（外部に見える操作） |
| G-c | CI が緑、レビュー対応済み | PR、CI 結果、未実行の検証 | `dev` へのマージ |
| G-d | 仕様の矛盾・不足を見つけたとき | UCR 案（`SPEC-000 §15.2` 形式） | 該当部分の実装（止める） |

クリティカル領域（L1-2〜L1-6）は G-b の前に、**担当外の人（担当2）が reviewer の結果を確認**する（親計画書の共通手順 5）。

#### 1.5 1 つの PR を作る手順（agent の回し方）

1. `git fetch` → `origin/dev` からブランチを作る。
2. **planner**: WP 計画書を作る / 更新する（PR ごとの範囲は本書に従う）。→ G-a。
3. **tester**: C1 を作る。テストが「意図した理由で」失敗することを確認する。
4. **coder**: C2〜C5 を作る。途中で仕様と食い違ったら止めて G-d。
5. 検証（§Verification plan）。最初の失敗と修正後の clean run を区別して記録する（`DEV-TST-010`）。
6. **reviewer**: 計画書・仕様・diff だけを根拠にレビュー。指摘は担当別に戻し、C6 以降で対応する。
7. 完了報告 → G-b → PR 作成 → CI → G-c → マージ。
8. マージ後、`dev` で `pnpm validate:traceability` が通ることを確認し、次の PR の起点にする。

E2E（`pnpm test:e2e`）は `127.0.0.1:3100` を専有するので、複数の tester を同時に走らせない。backend の DB テストはファイルごとに独立した一時 DB を使うので並走できるが、同じ PostgreSQL に対する DDL fault のテストを共有 DB で走らせない。

---

### Implementation steps

#### 全体の順序と PR 一覧

週は親計画書の目安。PR の ID は本書内の呼び名で、GitHub の番号ではない。**太字の PR-GK-*** は簡易スコープ内（A-1）で増えた PR で、コミット列は別文書 §4.2 にある。

| 週 | PR | 内容 | 依存 |
|---|---|---|---|
| W1 | #41、#46、PR-S0-0c | 既存 PR のマージ、lock timeout 実装の取込み | — |
| W1 | **PR-SPEC-IDM**（仕様） | UCR: Transport Idempotency の保存先 | — |
| W1 | **PR-SPEC-SEED**（仕様） | UCR: Event・Entry Offering などの初期データの作り方 | — |
| W4〜W5 | **PR-SPEC-MAIL**（仕様） | メール Provider を ZeptoMail に変更（冪等性の代替、結果不明の照合、Webhook、設定、Secret）。**マージ目標 12/18** | ZeptoMail の spike（担当2、W2〜W3）、運営者の M-1〜M-6 |
| W6 | **M-RL** | Rate Limit class と path の改名（registry、operations、tests、`SPEC-110 §56.1`） | PR-SPEC-MAIL のマージ |
| W1 | PR-SPEC-RELSCOPE（仕様） | `UCR-RELSCOPE-001`。内容は別文書 §3。**最優先** | — |
| W1 | PR-S0-2 | DB の schema / transactions の骨組み、採番ルール | —（#46 と独立） |
| W1 | PR-S0-4 | `audit_events` の表と writer | PR-S0-2 |
| W1〜W2 | PR-S0-1a、PR-S0-1b | 契約と route のファイル分割 | **#46 のマージ後** |
| W2 | PR-S0-3a、3b、3c | エラー封筒、ページング、冪等性入力 | PR-S0-1b |
| W2〜W3 | **PR-S0-3d** | 冪等性の replay 記録の保存と `409 IDEMPOTENCY_KEY_REUSED` | PR-S0-3c、**PR-SPEC-IDM のマージ** |
| W2 | PR-S0-5 | 通知 enqueue と Review 起票の**型**（表は後） | PR-S0-1a |
| W2 | PR-L2-2 | 公開・販売系の表（Karaoke の販売設定、Goods、Goods 在庫を含む 8 表） | PR-S0-2、PR-SPEC-RELSCOPE |
| W2 | **PR-GK-1** | Karaoke の Scope と予約枠の表 | PR-L2-2 |
| W2〜W3 | **PR-SEED** | 初期データの投入（Event、Entry Offering） | PR-L2-2、**PR-SPEC-SEED のマージ** |
| W3 以降 | **PR-GK-6** | Goods・Karaoke の初期データ（販売停止の Goods 1 件、販売設定、Scope、予約枠） | PR-SEED、PR-GK-1 |
| W2 | PR-L2-3 | 公開読取 API 6 本 | PR-L2-2、PR-S0-3b |
| W1〜W3 | PR-L2-1a、1b、1c | Profile の参照・更新・作成、実 Neon の差異修正 | PR-S0-1b |
| W3 | PR-L1-1a | orders・決済系の表（**checkpoint 1**） | PR-GK-1 |
| W3 | **PR-GK-2**、**PR-GK-3** | Karaoke の予約側 4 表、Goods の履行側 3 表（並行して作り、順にマージ） | PR-L1-1a |
| W3 | PR-L1-1b | Ticket・QR・Check-in の表（前倒し） | PR-GK-2 |
| W3 | PR-L1-1c | 通知・Review の表と enqueue / 起票関数 | PR-L1-1b、PR-GK-3、PR-S0-5 |
| W3〜W5 | PR-L1-2a〜2e | 購入の判定、在庫確保、購入開始、注文参照、取消 | PR-L1-1c |
| W4〜W5 | PR-L1-3a〜3d | Stripe Session 生成、Checkout 開始、結果不明、照合 | PR-L1-2d |
| W4〜W5 | PR-L1-4a〜4d | Webhook 受信、確定 transaction、照合（**M3**） | PR-L1-3c |
| W6 | PR-L1-5a〜5d | QR 鍵、Ticket 参照、QR 表示、整合の読み出し | PR-L1-4b |
| W6 | PR-L1-6a、6b | 入場確認 | PR-L1-5c |
| W6 | PR-L1-7a〜7d | 全額返金、返金 Webhook、照合（**checkpoint 2**） | PR-L1-4c |
| W7 | PR-L2-4a、4b | Role 管理 | PR-S0-4 |
| W7 | PR-L2-7a、7b | 注文・Ticket の管理参照 | L1-1、L1-5 |
| W7 | **PR-GK-4** | Goods の公開読取 API（`API-PUB-010`、`011`） | PR-L2-3 |
| W7〜W8 | **PR-GK-5** | Karaoke の公開読取 API（`API-PUB-006`〜`009`） | PR-GK-4 |
| W8 | PR-L2-5a〜5d | 公開情報の管理（Event、FAQ、お知らせ、Logo） | PR-L2-2、PR-S0-4 |
| W8 | PR-L2-6 | 販売設定の管理 | PR-L2-2、PR-S0-4 |
| W9 | PR-L2-8a〜 | Rate Limit の仕上げ、観測性 | #46、担当2の #42〜#45 |

**#46 が遅れた場合の逃げ道:** PR-S0-2、PR-S0-4、PR-L2-2 は `packages/db` だけを触り、#46 と衝突しない。#41 / #46 のレビューが長引いたら、この 3 本を先に進める。PR-S0-1a / 1b は `app.ts`・`rule-code-map.json`・`test-manifest.json` で #46 と大きく衝突するので、#46 のマージを待つ。

---

#### S0-0: 既存 PR の整理（W1）

**これは何をする作業か:** 進行中の 2 本の PR を `dev` に入れ、以降の作業の土台を揃える。新しい機能は作らない。

| 手順 | 内容 | 完了条件 |
|---|---|---|
| 1 | ローカルの `dev` を `origin/dev` に同期する | `git log -1 dev` が `origin/dev` と同じ |
| 2 | **#41**（仕様: 共有 Rate Limit）の第 6 回レビュー対応の再レビューを受け、承認後にマージ | #41 が `dev` に入る |
| 3 | **#46**（実装）の base を `dev` に付け替える。`dev` を merge し、CI を初めて通す。`CHANGES_REQUESTED` の指摘に追加コミットで対応 | CI 緑、#46 が `dev` に入る |
| 4 | **PR-S0-0c**: `fix/db-retry-55p03-http-errors` に `dev` を merge し、PR を作る（base `dev`）。#40 の仕様（lock timeout を retry 対象に、405 / 415 のエラーコード）に対する実装 | CI 緑でマージ。親計画書の O-6 を閉じる |
| 5 | `test:backend` の既知の失敗 2 件（`TC-DB-FOUNDATION-006`、`TC-FOUNDATION-RUNTIME-022`）を CI（Linux）で確認する | CI で通るなら Windows 固有として記録。CI でも落ちるなら Issue を起票し、原因を調べてから S0 に入る |

- **承認時の確認点:** #46 は 12,000 行超。マージ前に、Rate Limit の class 割当表（`SPEC-110 §56.1`）と実装の registry が一致していること、Redis が使えないとき `503` で止まること（fail-closed）を reviewer の結果で確認する。
- **注意:** 手順 4 と #46 はどちらも `packages/reliability`・エラーコード表に触れる。#46 を先にマージし、PR-S0-0c 側で競合を解く。

#### 仕様 PR: UCR 2 本（W1、PR-SPEC-IDM と PR-SPEC-SEED）

**これは何をする作業か:** 仕様に書かれていない 2 点を、実装より先に仕様書へ書き足す。実装者が推測で表や手順を作ると、後で仕様と食い違うため。仕様 PR は実装 PR と分け、先にマージする（`AGENTS.md §6`、`DEV-GEN-009`）。

共通の手順:

1. planner が対象の Canonical Owner と `depends_on` を読み、**本当に定義がないこと**を確かめる（下表の「先に確認する所」）。定義が見つかったら UCR は出さず、本書の該当 PR をその定義に合わせる。
2. UCR を `SPEC-000 §15.2` の形式（対象 / 現在の仕様 / 要求する変更 / 理由 / 変更しない場合の影響 / 影響を受ける仕様書）で書き、選択肢と推奨を付けて利用者に示す（G-d）。
3. 利用者が選んだ内容を Canonical Owner の**本文**へ反映する（UCR の記録だけでは実装の根拠にならない。`DEV-GEN-001`）。frontmatter を保ち、SemVer を正しく上げる。影響する下流の仕様（テスト、受入、traceability の参照）も同じ PR で直す。
4. コミットは `docs(specs): record UCR-...` → `docs(specs): incorporate UCR-... into SPEC-NNN` → 下流の追随、の順。`pnpm validate:traceability`（仕様の参照先の実在検査を含む）を通す。
5. マージ後に、対応する実装 PR（PR-S0-3d、PR-SEED）の WP 計画を作る。

| | PR-SPEC-IDM | PR-SPEC-SEED |
|---|---|---|
| ブランチ | `docs/spec-ucr-idempotency-store` | `docs/spec-ucr-initial-data` |
| UCR の ID | 起票時に Canonical Owner の採番に従う（現在の最大は `UCR-110-002`、`UCR-100-003`） | 同左 |
| 分かっていること | `SPEC-110 §18` と `SPEC-170 §28` は「同じ Principal + Operation + 正規化した request + 同じ key なら既存の結果へ収束」「同じ key で別内容は `409`」を要求する。`SPEC-170 §28` は保存の障害にも触れている。一方 `SPEC-100` には保存する表がない | `SPEC-110 §46` の Event は参照と更新だけ、`§48.1` の Entry Offering は一覧・詳細・更新だけで、作成の Operation がない。`SPEC-100`・`130`・`180` に初期データの記述は見つからなかった（キーワード検索の範囲） |
| 先に確認する所 | `SPEC-140`・`SPEC-150` の本文、`SPEC-180` の Redis の用途 | `SPEC-130`（管理機能）、`SPEC-180`（deploy 手順）、`SPEC-150 §20`（初期 Administrator の bootstrap。似た「通常 API の外の投入」の前例） |
| 仕様で決めること | (1) 保存先（業務 DB の表 / Redis）。(2) 保存する項目（応答の全体か、結果への参照だけか。応答に個人情報や Checkout URL が含まれる場合の扱い）。(3) 保持期間と削除。(4) 保存に失敗したときの応答（Domain 側の冪等性で二重は防げる前提。`API-IDM-001`）。(5) 処理中に同じ key が来たときの応答 | (1) 投入の方法（migration に含める / 専用の運用コマンド / 管理 API を足す）。(2) 環境ごとの値の持ち方（実在の会場名や価格をリポジトリに置かない方法）。(3) 何回実行しても同じ結果になること。(4) Audit の要否。(5) 対象（Event、Entry Offering。別文書の案を採る場合は Goods・Karaoke の初期データも） |
| 選択肢の例（決定は利用者） | 業務 DB の表は transaction と同じ commit で書けて、照合が単純。Redis は速いが、消えうることと、業務の結果と別々に書くことを前提にした設計が要る | migration に実値を入れると、ファイルが不変であるため後から直せない。運用コマンドは bootstrap の前例に近い。管理 API の追加は Operation と Capability の追加になり、仕様の変更が最も大きい |
| マージが遅れた場合 | PR-S0-3d だけが待つ。L1 は Domain 側の冪等性で二重を防げるので進められる。**ただし `Idempotency-Key` 必須の Operation の完了条件（同じ key の別内容は `409`）は、PR-S0-3d のマージまで未達として報告する** | PR-SEED だけが待つ。テストは fixture で行を作るので進められる。**staging の結合確認（M1 の「公開ページが実 API」）は PR-SEED のマージまでできない** |

#### S0-2: DB の骨組みと採番ルール（W1、PR-S0-2）

**これは何をする作業か:** これから約 15 個の表を足す前に、表の定義ファイルと transaction 関数の置き場所を仕様の構成（`SPEC-100 §55`）に揃える。表は増やさない。

ブランチ `chore/s0-2-db-schema-skeleton`。

| コミット | 内容 |
|---|---|
| C1 `test(db): pin schema exports before reorganizing` | `@off-r39x/db` の公開 export と、既存の Profile / Role の読み書きが変わらないことを固定するテスト |
| C2 `refactor(db): add app-schema.ts and common.ts` | `pgSchema('app')` を 1 か所で定義。ID・public ref・timestamp の小さな helper |
| C3 `refactor(db): move profiles.ts to schema/identity.ts` | ファイル名を仕様の構成に合わせる。`schema/index.ts` で再 export |
| C4 `chore(db): add transactions/ and document migration numbering` | `transactions/profile.ts`（既存の Profile 関連を移すか、空の入口）。`packages/db/README.md` に下の採番ルールを書く |
| C5 `chore(traceability): update code paths for db reorganization` | `rule-code-map.json` の `code_paths` を新しいパスへ |

**採番ルール（README に書く内容）**

1. ファイル名は `NNNN_<snake_case>.sql`。番号は `dev` の最新 + 1（`SPEC-100 §59`「最新番号から継続」）。
2. 1 PR に 1 ファイル。番号は**マージ直前に確定**し、競合したら後からマージする側が番号を上げる。
3. `dev` にマージしたファイルは不変。修正は新しい番号で行う。
4. ファイル内の順序は「親の表 → 子の表 → UNIQUE → FK → CHECK → partial index → 権限（GRANT / REVOKE）」。制約にはすべて名前を付け、関連する `DB-*` Rule ID を SQL コメントに書く（`SPEC-100 §57`）。
5. migration を変えたら `schema-contract.json` を同じコミットで更新する。
6. 予定する並び（番号は仮。簡易スコープ内の決定を反映した全 9 本。親の表が先に存在する順）:

| 番号 | ファイル（仮） | 表 | PR |
|---|---|---|---|
| 0002 | `audit_events` | `audit_events` | PR-S0-4 |
| 0003 | `public_content_sales` | `events`、`faq_items`、`announcements`、`sponsor_logos`、`entry_ticket_offerings`、`karaoke_sales_configurations`、`goods`、`goods_inventory` | PR-L2-2 |
| 0004 | `karaoke_scopes_slots` | `karaoke_exclusive_scopes`、`karaoke_slots` | PR-GK-1 |
| 0005 | `orders_payments` | `orders`、`order_items`、`entry_sales_allocations`、`checkout_attempts`、`payment_bindings`、`webhook_receipts`、`refund_records` | PR-L1-1a |
| 0006 | `karaoke_reservations` | `karaoke_holds`、`karaoke_reservations`、`karaoke_tickets`、`karaoke_checkins` | PR-GK-2 |
| 0007 | `goods_fulfillment` | `goods_order_items`、`goods_sales_allocations`、`goods_handoffs` | PR-GK-3 |
| 0008 | `entry_ticket_qr_checkin` | `entry_tickets`、`qr_tokens`、`entry_checkins` | PR-L1-1b |
| 0009 | `cross_functional` | `notification_requests`、`consistency_review_cases` | PR-L1-1c |

- **完了条件:** `pnpm validate:migrations`、`pnpm typecheck`、`pnpm test:backend` が通る。migration ファイルに変更がない（`git diff --stat` で確認）。
- **承認時の確認点:** `0001_foundation.sql` と `schema-contract.json` が 1 文字も変わっていないこと。

#### S0-4: Audit の表と writer（W1、PR-S0-4）

**これは何をする作業か:** 「誰が・いつ・どの権限で・何を変えたか」を残す監査記録の表（`app.audit_events`）と、それに 1 行書く関数を作る。管理操作や入場確認は、業務の更新と**同じ transaction** で監査記録を書く必要がある（書けなければ業務の更新も取り消す。`SPEC-160 §36.1`）ので、最初に用意する。

ブランチ `feat/s0-4-audit-events`。分類: Observability / Audit、Database schema。

| コミット | 内容 |
|---|---|
| C1 `test(db): audit_events constraints, append-only and atomicity` | (1) 列・制約・索引が `SPEC-160 §33.1` と一致。(2) 実行時 role で `UPDATE` / `DELETE` が拒否される。(3) 監査の INSERT が失敗すると、同じ transaction の業務更新も残らない。(4) 許可リスト外の `audit_event_type` を CHECK が拒否 |
| C2 `feat(db): add audit_events migration (0002)` | 30 列、索引 9 本、CHECK（`audit_event_type`、`actor_type`、`precondition_result`、`audit_result` の許可リストは `SPEC-160 §19`・`§32` から）。権限は**実行時 role に INSERT のみ**（`§33.2`）。`schema-contract.json` |
| C3 `feat(db): insertAuditEvent within caller transaction` | 呼出し側の transaction を受け取って 1 行 INSERT する関数。全行ダンプを受け付けない型（`before_state` / `after_state` は状態名、`safe_change_summary` は操作別の許可項目だけ。`§35`） |
| C4 `chore(traceability): map OBS-AUD-004..008` | |

- **完了条件:** 上記テストが実 PG17 で通る。まだどの API からも呼ばれていなくてよい。
- **承認時の確認点:** 実行時 role に `UPDATE` / `DELETE` 権限がないこと。本文・メールアドレス・QR・Secret を入れられない型になっていること（`OBS-AUD-006`）。
- **WP 計画で決めること:** どの実行時 role（API / 照合 Worker / メール Worker）に INSERT を与えるか（最小権限）。`SPEC-100 §55` の構成例に audit 用の schema ファイル名がないので、`schema/audit.ts` とするかを `DEV-AI-003` の判断として記録する。

#### S0-1: 契約と route のファイル分割（W1〜W2、2 PR、#46 のマージ後）

**これは何をする作業か:** いま 1 ファイルにまとまっている API の定義を、仕様の構成（`SPEC-110 §14`）のファイルに分ける。**動きは一切変えない。** 以降の PR が「自分のファイルを足して、登録を 1 行足す」だけで済むようにする引越し作業。

##### PR-S0-1a: `api-contract` の分割（`refactor/s0-1a-api-contract-schemas`）

| コミット | 内容 |
|---|---|
| C1 `test(api-contract): pin public exports and envelope schemas` | export 名の一覧と、エラー / 成功の封筒が同じ入力に同じ結果を返すことを固定 |
| C2 `refactor(api-contract): split errors and common schemas` | `src/schemas/errors.ts`（エラーコード表、エラー封筒）、`src/schemas/common.ts`（成功封筒、uuid・時刻・金額の共通型） |
| C3 `refactor(api-contract): move principal schema to schemas/profile.ts` | `index.ts` は再 export だけにする |
| C4 `chore(traceability): update code paths` | |

##### PR-S0-1b: `apps/api` の分割（`refactor/s0-1b-api-route-modules`）

| コミット | 内容 |
|---|---|
| C1 `test(api): characterize current HTTP behavior` | 既存の `foundation-api-*` で足りない部分だけ追加（ヘッダ、`X-Request-Id`、drain 中の `503`、未知 path の `404`、ログの `http_route` の値） |
| C2 `refactor(api): extract middleware/request-context.ts` | request ID の付与、完了ログ |
| C3 `refactor(api): extract auth, principal and capability middleware` | token 検証（DB なし）と Principal 解決（DB あり）は**別ファイル・別段**のまま保つ（`SPEC-110 §24.1`。間に Rate Limit の段階 2 が入る） |
| C4 `refactor(api): add routes/self-profile.ts and rpc.ts` | `API-AUTH-001` を route モジュールへ。`rpc.ts` が `/api/v1/public`・`self`・`staff`・`admin` の型を export（Webhook は RPC の型に入れない。`§15`） |
| C5 `chore(api): add empty route, service and repository modules` | `routes/public.ts` などを「中身なしで登録済み」にする。`services/`、`repositories/` の入口 |
| C6 `chore(traceability): update code paths` | |

- **完了条件:** C1 を含む既存テストが**修正なし**で通る。`pnpm check:boundaries`、`validate:traceability`、`test:backend`、`build:backend` が通る。
- **承認時の確認点:** テストの期待値を書き換えていないこと（期待値を変える必要が出たら、それは構成変更ではなく挙動変更なので止める）。完了ログの `http_route` の許可リストが、route を足すたびに 1 か所で増やせる形になっていること。

#### S0-3: 共通ミドルウェア（W2、3 PR）

**これは何をする作業か:** すべての API が共通で使う「エラーの返し方」「一覧のページ送り」「再送を見分けるヘッダの受け方」を先に 1 回だけ作る。

##### PR-S0-3a: エラー封筒と成功封筒（`feat/s0-3a-envelopes`）

| コミット | 内容 |
|---|---|
| C1 `test(api): error mapping and envelope contract` | `SPEC-110 §21` の全コードと HTTP status・`retryable` の対応、`details` が許可項目だけであること、SQLSTATE・stack・内部 ID が出ないこと、`405` の `Allow` ヘッダ |
| C2 `feat(api-contract): allowlisted error details` | `details` を `null` 固定から「検証エラーの field 一覧」「`item_failures`」などの判別共用体へ。未知の形は通さない |
| C3 `feat(api): domain result to HTTP mapping helper` | service の結果（成功 / 既知の競合 / 一時失敗）を封筒に変える 1 か所。既知の制約違反（`23505` など）を一律 `500` にしない入口（`§21` 末尾） |
| C4 `chore(traceability)` | |

##### PR-S0-3b: ページング（`feat/s0-3b-pagination`）

| コミット | 内容 |
|---|---|
| C1 `test(api): cursor codec and list query schema` | `limit` 1〜100（既定 30）、未知の query は `400 VALIDATION_FAILED`、cursor の改ざんは `400`、内部 ID が cursor から読めない、別の filter で作った cursor を拒否 |
| C2 `feat(api): opaque signed cursor codec` | sort key + Public Reference を署名付きで encode（`§12`） |
| C3 `feat(api-contract): list envelope and query schema builder` | `{ items, page: { next_cursor, has_more } }`。Operation ごとの固定 schema を作る helper（任意の sort・列名を受けない。`API-QRY-001`〜`004`） |
| C4 `chore(traceability)` | |

- **WP 計画で決めること:** cursor の署名に使う鍵の出どころ。`SPEC-180` の Secret 一覧に該当がなければ UCR 候補（新しい Secret を勝手に足さない）。

##### PR-S0-3c: 冪等性入力（`feat/s0-3c-idempotency-input`）

| コミット | 内容 |
|---|---|
| C1 `test(api): Idempotency-Key header validation and fingerprint` | 16〜128 文字の ASCII、欠落・不正は `400`、同じ内容は同じ fingerprint、順序や空白の違いを正規化 |
| C2 `feat(api): middleware/idempotency.ts` | ヘッダの検証、Principal + Operation ID + 正規化した request の fingerprint を context に載せる |
| C3 `chore(traceability)` | |

- **この PR に含めないもの:** replay（同じキーなら前回の応答を返す）の**保存**。PR-S0-3d で行う。それまでも二重実行は Domain 側（Business Cause と UNIQUE 制約）で止まる設計なので（`API-IDM-001`）、L1 の実装は進められる。
- **承認時の確認点（3 本共通）:** 判定できないときに通していないこと（fail-closed）。エラー応答に内部情報が出ていないこと。

##### PR-S0-3d: 冪等性の replay 記録（`feat/s0-3d-idempotency-store`、PR-SPEC-IDM のマージ後）

**これは何をする作業か:** 同じ `Idempotency-Key` の再送に前回と同じ結果を返し、同じ key で内容が違えば `409` を返すための記録を保存する。保存先と項目は PR-SPEC-IDM で決まった仕様に従う。

| コミット | 内容 |
|---|---|
| C1 `test(api): transport idempotency replay and key reuse` | `SPEC-170 §28` の 5 項目: 同じ key・同じ内容は既存の結果、同じ key・別内容は `409 IDEMPOTENCY_KEY_REUSED`、別の key でも同じ Business Cause なら二重の効果なし、`request_id` が違っても二重を許さない、保存が失敗しても二重の効果なし。別の Principal の key と衝突しない |
| C2 `feat(db): ...`（保存先が業務 DB の表に決まった場合だけ） | migration（番号はその時点の最新 + 1）と `schema-contract.json` |
| C3 `feat(api): persist and replay transport idempotency results` | middleware に保存と照会を足す。対象は `SPEC-110 §18` の一覧にある Operation だけ（`DEV-API-007`） |
| C4 `chore(traceability)` | `API-IDM-001`、`002`、`TST-IDM-001` |

- **既存の route への適用:** この PR のマージ時点で `Idempotency-Key` を受ける Operation が既にあれば、同じ PR で配線する。以降の PR は route の定義に 1 行足すだけにする。
- **承認時の確認点:** 保存する内容に Secret・QR・Checkout URL などが残らないこと（仕様で決めた項目だけ）。保存の障害で業務の二重実行が起きないこと。

#### S0-5: 通知 enqueue と Review 起票の型（W2、PR-S0-5）※親計画書から変更（A-2、決定済み）

**これは何をする作業か:** 「購入が確定したら確認メールを依頼する」「直せない不整合を人の確認待ちにする」ための**受け渡しの形（型）だけ**を先に決める。表は orders などを参照するため、この時点では作れない（PR-L1-1c で作る）。担当2（メール Worker、Consistency Review）と早めに形を合わせることが目的。

ブランチ `feat/s0-5-notification-review-ports`。

| コミット | 内容 |
|---|---|
| C1 `test(application): notification and review port contracts` | 型の検証（通知種別の有限集合、`render_context` に入れてよい項目、`dedupe_key` の決め方が決定的であること） |
| C2 `feat(application): NotificationEnqueueInput and ReviewCaseOpenInput` | 入力の型と Zod schema、`business_cause_key`・`dedupe_key` の導出関数（純粋関数） |
| C3 `chore(traceability)` | |

- **完了条件:** 担当2が型をレビューして合意。`SPEC-120` が定める通知種別・`render_context` の許可項目と一致。
- **承認時の確認点:** `render_context` にメールアドレスや Secret が入らない型になっていること。

#### S0-6: 取込み順の確認（PR なし）

S0 の各 PR がマージされた時点で、次を確認して親計画書の完了条件を満たす: 空の route が登録済み / `check:boundaries`・`validate:traceability`・`test:backend`・`build:backend` が緑 / 以降の PR が `app.ts`・`api-contract/src/index.ts` をほぼ触らない。担当2へ「S0 完了、共通ファイルを触ってよい範囲」を連絡する。

---

#### L2-2: 公開・販売系の表（W2、PR-L2-2）と初期データ（PR-SEED）

**これは何をする作業か:** イベント情報、FAQ、お知らせ、協賛ロゴ、入場券の販売設定（価格・販売期間・定員）に加え、Karaoke の販売設定、Goods とその在庫を保存する 8 つの表を作る（簡易スコープ内の決定による。Karaoke / Goods の 3 表は行を入れるだけで、販売は停止のまま）。注文の表（L1-1）がこの販売設定を参照するので、先に要る。

ブランチ `feat/l2-2-public-content-sales-migration`。

| コミット | 内容 |
|---|---|
| C1 `test(db): public content and sales constraints` | 各表の列・制約・索引（`SPEC-100 §13`、`§15`、`§38`）。Goods と在庫が 1:1（`DB-GDS-001`）、Goods 在庫の `held + committed <= saleable_capacity`、Karaoke の販売設定は利用 15 分・整備 5 分で固定。境界値: `starts_at < ends_at`、状態の 3 値、`PUBLISHED` なら `published_at` 必須、`held + committed <= sales_capacity`、`purchase_limit > 0`、Logo の文字数 |
| C2 `feat(db): add public content and sales migration (0003)` | 8 表、名前付き制約、索引、権限。`schema-contract.json` |
| C3 `feat(db): drizzle schema for public content and sales` | `schema/public-content.ts`、`schema/sales.ts` |
| C4 `chore(traceability)` | |

- **含めないもの:** Karaoke の Scope・予約枠（PR-GK-1）、配送先・追跡番号などの列（`SPEC-100 §15.3`）。親計画書の「既存の business_profiles / role_assignments への追加」は、現行の `0001` が仕様と一致しているため**差分なし**と判断した（WP 計画で再確認）。
- **完了条件:** 空の DB に 0001〜0003 を順に適用できる。既存コード（旧 build）がこの migration 適用後も動く。
- **承認時の確認点:** 定員の CHECK（過販売の最後の防御）が入っていること。

**PR-SEED: 初期データ（PR-SPEC-SEED のマージ後）。** Event 1 件と Entry Offering を、仕様で決まった方法で投入する。コミット列は C1 テスト（2 回実行しても行が増えない、投入後に公開 API が返す、実在の値がリポジトリに入っていない）→ C3 / C4 実装（方法が運用コマンドなら `packages/db` の CLI、migration なら migration ファイル）→ C5 traceability。**実際の会場名・日時・価格は Secret ではないが公開前の情報なので、リポジトリには合成データだけを置き、実値の入れ方は仕様に従う。** 別文書の案を採る場合は、Goods・Karaoke の初期データ（別文書 PR-GK-6）も同じ仕組みに乗せる。

#### L2-3: 公開読取 API（W2、PR-L2-3）

**これは何をする作業か:** ログインなしで見られる情報（イベント、FAQ、お知らせ、入場券の販売情報、協賛ロゴ）を返す API 6 本。公開状態（`PUBLISHED`）のものだけを返す。

ブランチ `feat/l2-3-public-read-api`。Operation: `API-PUB-001`〜`005`、`012`。

| コミット | 内容 |
|---|---|
| C1 `test(api): public read operations` | 6 本それぞれ: `PUBLISHED` だけ返る、0 件は空配列、下書き・アーカイブが漏れない、お知らせ詳細は非公開と不存在がどちらも `404`、DB 障害は `503`（空に偽装しない）、Rate Limit class `public_read` |
| C2 `feat(api-contract): schemas/public.ts` | 応答の Zod schema |
| C3 `feat(db): public content read repository` | 公開条件を SQL の WHERE に入れる（クライアントに絞り込ませない。`DB-SAL-001`） |
| C4 `feat(api): routes/public.ts for API-PUB-001..005, 012` | handler は parse → service → 応答だけ |
| C5 `chore(traceability)` | |

- **含めないもの:** `API-PUB-006`〜`011`（Karaoke / Goods）。W7〜W8 の PR-GK-4、PR-GK-5 で出す（同じ `routes/public.ts` に追加）。
- **承認時の確認点:** 未設定の日時・会場が `null` のまま返り、推測値で埋めていないこと。

#### L2-1（API 側）: Profile と実 Neon の差異修正（W1〜W3、3 PR）

**これは何をする作業か:** ログインした本人の「業務上のプロフィール」（表示名だけを持つ）を作る・読む・直す API と、実際の Neon Auth につないだときに見つかった差異の修正。ログイン画面そのものは Neon Auth が担う。

| PR | Operation | コミット列 |
|---|---|---|
| PR-L2-1a `feat/l2-1a-self-profile` | `API-AUTH-002`（参照）、`API-AUTH-004`（更新） | C1 テスト（表示名: trim、空→NULL、1 / 80 / 81 文字、制御文字拒否、未知 field は `400`、他人を指定できない）→ C3 repository（本人の行だけ更新）→ C4 schema・service・route（Rate Limit class `self_read` / `profile_mutation`）→ C5 traceability |
| PR-L2-1b `feat/l2-1b-profile-provision` | `API-AUTH-003`（作成） | C1 テスト（新規 `201` / 既存 `200`、同時 20 リクエストでも 1 行、メール未確認は `403`）→ C3 `INSERT ... ON CONFLICT (auth_subject) DO NOTHING` + 再 select（`DB-AUTH-001`）→ C4 **Profile がまだない人を通す専用の guard**（既存の guard は Profile なしを拒否する）と route → C5 |
| PR-L2-1c `fix/l2-1c-neon-compat` | — | 担当2の実機確認（調整 B）の結果を受けて作る。issuer / audience / JWKS の固定設定、中継の Cookie / redirect の差異修正。**仕様と違う挙動が必要なら UCR の仕様 PR を先に出す** |

- **完了条件:** staging の実 Neon で 登録 → ログイン → `provision` → `GET /self/principal` が通る（担当2の観測結果が根拠）。
- **承認時の確認点:** PR-L2-1b の guard が「Profile なし」以外の拒否条件（未認証、メール未確認）を緩めていないこと。

---

#### L1-1: 注文・決済・Ticket・通知の表（W3、3 PR ＋ PR-GK-2、PR-GK-3）

**これは何をする作業か:** 購入から入場までを記録する表を作る。親計画書は 7 表（PR-L1-1a）だけだが、外部キーの都合で Ticket の表と通知・Review の表もここで続けて作る（A-2）。コードはまだ足さない。

| PR | 表 | 主な制約（承認時に見る所） |
|---|---|---|
| **PR-L1-1a** `feat/l1-1a-orders-payments-migration`（0005） | `orders`、`order_items`、`entry_sales_allocations`、`checkout_attempts`、`payment_bindings`、`webhook_receipts`、`refund_records` | 注文状態の 7 値と時刻の整合 CHECK／明細の「目的と参照先」の排他 CHECK／Allocation の 3 状態と時刻／**有効な決済は注文あたり 1 件**（`ux_payment_bindings_order_active`）／Stripe の Event ID・Session ID の UNIQUE／**有効な全額返金は注文あたり 1 件**（`ux_refund_records_order_live_full`）／支払期限 = Session 作成 + 30 分（生成列） |
| **PR-L1-1b** `feat/l1-1b-entry-ticket-qr-migration`（0008） | `entry_tickets`、`qr_tokens`、`entry_checkins` | Ticket は `(order_item_id, issuance_ordinal)` で UNIQUE（二重発行防止）／有効な QR は Ticket あたり 1 件／**Check-in は Ticket あたり 1 件**（二重入場の最後の防御）／QR の平文を持つ列がない |
| **PR-L1-1c** `feat/l1-1c-cross-functional-migration`（0009） | `notification_requests`、`consistency_review_cases` ＋ enqueue / 起票の repository 関数 | `business_cause_key` UNIQUE（同じ原因の通知は 1 行）／`dedupe_key` UNIQUE（同じ不整合の案件は 1 行）／未解決の案件を引く partial index |

各 PR のコミット列: C1 `test(db)`（制約ごとに「違反する INSERT が拒否される」テスト、空 DB への順次適用、旧 build との両立）→ C2 migration + `schema-contract.json` → C3 Drizzle schema（`schema/orders.ts`、`payments.ts`、`entry-tickets.ts`、`cross-functional.ts`）。PR-L1-1c は C3 に `enqueueNotificationRequest(tx, input)` と `openConsistencyReviewCase(tx, input)`（どちらも呼出し側の transaction の中で動く）を足す → C5 traceability。

- **Karaoke / Goods の表との順序（v3）:** PR-L1-1a の前に PR-GK-1（予約枠）と PR-L2-2（Goods）が要る（`order_items` が参照）。PR-L1-1a の後、PR-GK-2（Karaoke の予約側）→ PR-L1-1b（`qr_tokens` が `karaoke_tickets` を参照）、PR-GK-3（Goods の履行側）→ PR-L1-1c（Review の表が両方を参照）の順にマージする。PR-GK-2 と PR-GK-3 は PR-L1-1a のレビュー中に並行して作っておく。これにより全表が `SPEC-100` どおりの列・制約で作れる。
- **checkpoint 1（W3 末）の判定対象は PR-L1-1a の `dev` マージ。** 未達なら調整 C（L2-4・L2-5・L2-6 を担当2へ）。
- **担当2への受け渡し:** PR-L1-1a のレビュー時に、注文・決済・返金の状態名（`SPEC-030` / `SPEC-070` が正）を担当2と確認する。PR-L1-1c のマージで、担当2は L3-1（メール Worker）の表を使える。`SPEC-120` が `notification_requests` に列（claim / lease など）を足している場合、その列は担当2がドラフトし、担当1が採番する。

#### L1-2: Entry 購入開始（W3〜W5、7 PR。v5 で PR-L1-2c-2・PR-L1-2d-2 を追加）

**これは何をする作業か:** 「入場券を n 枚買う」というリクエストを受け、販売期間・定員・1 人あたりの上限を確かめ、在庫を仮押さえして注文を作る。**同時に多数の人が買っても定員を超えない**ことがこの WP の核心。支払いはまだ始めない（L1-3）。

| PR | 内容 | コミット列の要点 |
|---|---|---|
| **PR-L1-2a** `feat/l1-2a-purchase-domain-rules` | 純粋な判定ロジック（`packages/domain`。外部 package を import しない） | C1 unit テスト → C3 販売期間の判定、購入可能数 = min(残定員, 上限 − 本人の確保済み + 確定済み)、不成立理由の列挙順（`SPEC-110` `API-PUR-ELG-001` の 9 種の順）、Purpose の導出 |
| **PR-L1-2b** `feat/l1-2b-purchase-eligibility` | `API-PUR-ELG-001`（購入できるかの照会。**何も書き込まない**） | C1 テスト（入力順を保つ、非公開と不存在を区別しない、他人の情報が出ない、DB に 1 行も増えない、`Cache-Control: private, no-store`）→ C3 読取り repository → C4 route |
| **PR-L1-2c** `feat/l1-2c-entry-allocation-repo` | `acquireEntryAllocationAndCreateOrder()`（在庫確保 + 注文作成の 1 transaction） | C1 **hot concurrency テスト**（定員 10 に 50 並列 → 成功はちょうど 10、counter と Allocation の合計が一致。上限 2 の人が 5 並列 → 2 まで。途中で失敗したら注文も counter も残らない）→ C3 lock 順「Profile → Offering（ID 昇順）」、counter 加算、Allocation `HELD`、Order `PREPARED`、明細の価格スナップショット。CHECK / UNIQUE 違反は「既知の競合」として読み直す |
| **PR-L1-2d** `feat/l1-2d-purchase-start-api` | 購入の primitive（Item の配列を受ける service。Cart と単品が共有する）と `API-PUR-ENTRY-001`（単品は primitive に 1 件渡す互換経路）。`API-PUR-CART-001` は mount しない | C1 テスト（新規 `201` / 再送 `200` で同じ注文、価格・所有者を body で受けない、売切れ・上限・期間外の応答（`UCR-110-016`。数量は 1〜2147483647、範囲外は `400`）、不成立で注文・Allocation・counter・記録が残らない、Rate Limit 段階 3 は事前確認で全件購入可能なときだけ評価）→ C4 service（`purchase_cause_key` による収束）・route。**Checkout の開始は port（interface）越し**にし、この PR では代役で検証。実 Stripe は L1-3。port の実装が渡されないときは route を registry に登録しない（L1-3c まで dev では `404`、照会と公開表示の Entry は `SALES_STOPPED` のまま） |
| **PR-L1-2c-2** `feat/l1-2c2-goods-allocation-repo` | Goods の在庫確保と注文作成（PR-L1-2c の primitive に Goods Item を足す。Profile → 全 Offering 昇順 → 全 Inventory 昇順の 1 transaction） | C1 hot concurrency テスト（在庫を超えない、上限、Entry と Goods の混在で 1 件でも不成立なら何も残らない）→ C3 Goods Allocation `HELD`、Goods Order Item、Inventory counter。販売設定の通貨を 1 つに制約する UCR（PAY-ORD-006）はこの PR か PR-L1-2d-2 で出す |
| **PR-L1-2d-2** `feat/l1-2d2-cart-purchase-api` | `API-PUR-CART-001`（Entry・Goods・混在の Cart を単一 Order に） | C1 テスト（不成立時の `item_failures`、Rate Limit 段階 3 が全 Item の distinct 参照を 1 回で評価、Purpose、Karaoke 混入・重複・件数の `400`、ENTRY と同じ key・同じ明細は同じ Order に収束）→ C4 Cart の adapter・route。mount すると UCR-110-004 により Goods の照会と公開表示が通常の判定になる |
| **PR-L1-2e** `feat/l1-2e-order-read-cancel` | `API-ORD-001`（一覧）、`API-ORD-003`（詳細 / 購入状況）、`API-ORD-002`（支払前の取消）、`releaseOrderResources()` | C1 テスト（他人の注文は `404`、polling で何も作られない、取消は `HELD` だけを解放し counter を 1 回だけ減らす、取消の再送は `200`、支払成功が不明なら盲目的に取消さない）→ C3 解放の repository（Order → Allocation → Offering の順）→ C4 route |

- **簡易スコープ内での追加（v3。詳細は別文書 §4.2「既存 PR への追加」）:** PR-L1-2a に Goods・Karaoke の購入可否の判定を足す。PR-L1-2b の照会は `GOODS` / `KARAOKE` も評価し、販売停止なら `purchasable = false`・理由 `SALES_STOPPED` を返す。Goods の購入開始は `API-PUR-CART-001` で行う（`UCR-RELSCOPE-001` の 2026-11-18 の決定。v5 で「PR-L1-2d は `GOODS` を含む Cart を不成立として返す」を削除）。Cart が mount されるまでは、UCR-110-004 により Goods は自動で `SALES_STOPPED` になり、Goods だけを拒否する分岐は作らない。`API-PUR-GDS-001`・`API-PUR-KRK-001` の route は登録しない。**応答の細部（別文書 R-4・R-5）は PR-SPEC-RELSCOPE で決まった内容に従い、推測で実装しない。**
- **担当2への受け渡し:** `releaseOrderResources()` は、担当2の照合ジョブ（支払期限切れの解放、L3-4）からも呼ばれる。引数と戻り値の型を PR-L1-2e のレビューで合意する。
- **承認時の確認点（担当2の確認も要る）:** hot concurrency の結果（成功件数 = 定員）。lock の順番が `SPEC-100 §47` と一致。価格を必ずサーバー側の販売設定から取っていること。

#### L1-3: Stripe Checkout（W4〜W5、4 PR）

**これは何をする作業か:** 注文に対して Stripe の決済画面（Checkout Session）を作り、その URL を返す。Stripe への通信は失敗も「応答なし」もありうるので、**同じ試行は必ず同じキーで問い合わせ直し、二重に決済画面を作らない**ことが核心。

| PR | 内容 | コミット列の要点 |
|---|---|---|
| **PR-L1-3a** `feat/l1-3a-stripe-checkout-provider` | `packages/providers/stripe` に Session 生成を追加。テスト用の Stripe 代役と fault point | C1 テスト（同じ idempotency key を必ず渡す、金額・通貨・期限、タイムアウト / 5xx / 応答喪失の分類）→ C3 `createCheckoutSession()`。SDK の自動 retry に任せず、回数と間隔は `SPEC-150 §11`（初回 + 同一キー 4 回、最大 30 秒） |
| **PR-L1-3b** `feat/l1-3b-checkout-attempt-repo` | Checkout Attempt の作成 / 回復、`bindCheckoutAndAwaitPayment()`（transaction B） | C1 DB テスト（同じ注文に並列で開始 → Attempt は 1 件、有効な binding は 1 件、金額不一致は bind しない）→ C3 Order → Attempt の順で lock、金額・通貨・期限の再検証、Order `PREPARED → AWAITING_PAYMENT` の条件付き更新 |
| **PR-L1-3c** `feat/l1-3c-checkout-api` | `API-CHK-001`（開始 / 再開）と、購入開始（PR-L1-2d）への実配線 | C1 テスト（`§29` の 12 手順: 有効な Checkout があれば再利用、確定済みは `409`、Stripe 成功後に DB 保存が失敗したら URL を返さない、結果不明は Attempt `UNKNOWN` で追跡、一時失敗は `424`）→ C4 service（transaction A → **Stripe（transaction の外）** → transaction B）・route。PR-L1-2d の Checkout の port（`CheckoutActivator`）を実装し、bootstrap に購入開始の依存を渡す（これで `API-PUR-ENTRY-001` が registry に登録され、照会と公開表示の Entry も通常の判定になる） |
| **PR-L1-3d** `feat/l1-3d-reconcile-checkout-attempt` | `reconcileCheckoutAttempt()`（調整 A） | C1 テスト（`UNKNOWN` の Attempt を同じキーで照会 → 成功なら bind、存在しなければ失敗に確定、判定できなければ Review 起票。2 回呼んでも結果は 1 つ）→ C3 関数本体と**結果の型**（判別共用体） |

- **担当2との合意（必須）:** PR-L1-3d のレビューで、`reconcile*` の引数（対象行の識別子）と戻り値（結果の種別）の型を確定する。合意前に担当2は L3-4 の本実装に入らない（親計画書の調整 A）。
- **承認時の確認点:** transaction の中で Stripe を呼んでいないこと。結果不明で**新しいキー**の Session を作っていないこと。Stripe の Session ID を必要以上にブラウザへ返していないこと。

#### L1-4: Stripe Webhook と確定 transaction（W4〜W5、4 PR）

**これは何をする作業か:** Stripe から「支払いが完了した」という通知（Webhook）を受け、本物であることを確かめ、注文を確定して入場券を発行し、確認メールを依頼する。**ブラウザが決済画面から戻ってきたことでは確定しない**（Stripe からの検証済みの通知だけが根拠）。通知は重複したり順番が前後したりするので、何度届いても入場券は 1 回分しか発行されないことが核心。

| PR | 内容 | コミット列の要点 |
|---|---|---|
| **PR-L1-4a** `feat/l1-4a-stripe-webhook-intake` | 受信の境界（**route はまだ登録しない**） | C1 テスト（生の body のまま署名検証、1 MiB 超は `413`、署名不正は `400` で**何も書かない**、現行 / 旧の 2 つの秘密の重なり期間、同じ Event ID の 2 回目は業務処理をしない、テスト / 本番モードの取り違えを拒否、保存する snapshot に住所・カード情報がない）→ C3 Receipt の重複排除 repository → C4 `webhooks/stripe.ts` |
| **PR-L1-4b** `feat/l1-4b-confirm-entry-purchase` | `confirmEntryPurchase()`（確定 transaction） | C1 **hot concurrency テスト**（注文の目的が Entry 以外なら確定せず Review 起票（別文書 R-6）。同じ Event を 10 並列 → Ticket は数量どおり、counter は 1 回だけ移動、通知依頼 1 件、Receipt `PROCESSED`。途中で失敗 → 何も残らない）→ C3 lock 順「Order → Allocation → Offering」、Allocation `HELD → COMMITTED`、counter 移動、Ticket を ordinal 1..N で発行、Order `CONFIRMED`、通知 enqueue、Receipt 更新を**同じ commit** で |
| **PR-L1-4c** `feat/l1-4c-webhook-dispatch` | Event の振り分けと route 登録（`API-WHK-001`） | C1 テスト（`checkout.session.completed`: Stripe の正の情報を取り直して金額・通貨・時刻を検証 → 確定。`checkout.session.expired`: 未払を確認して `EXPIRED` と解放。未購読 Event は `IGNORED`。取消・失効後に支払成功が来たら確定せず Review 起票（`PAY-WHK-013`）。処理結果と HTTP status の対応（`§32.2`）。Rate Limit は署名検証の**後**に global を評価）→ C4 service・route 登録 |
| **PR-L1-4d** `feat/l1-4d-reconcile-payment-confirmation` | `reconcilePaymentConfirmation()`（調整 A） | C1 テスト（Webhook を取りこぼした `AWAITING_PAYMENT` の注文を Stripe と照合して確定 / 失効 / Review。Webhook と同時に走っても二重確定しない）→ C3 関数本体（PR-L1-4b を再利用） |

- **M3（W5 末）:** staging で Stripe テストモードの決済 → Ticket 発行。担当2の Web（購入導線）と結合して確認する。
- **承認時の確認点（担当2の確認も要る）:** 署名検証に失敗したリクエストが DB に 1 行も残さないこと。重複 Webhook の並列テストの結果。確定の根拠が検証済みの Stripe 情報だけであること。生の Webhook body をログ・DB に残していないこと。

#### L1-5: Ticket と QR（W6、4 PR）

**これは何をする作業か:** 購入者が自分の入場券を見て、入場用の QR コードを表示できるようにする。QR の中身（秘密の文字列）は**そのまま DB に保存しない**。照合用には一方向の要約（HMAC）を、再表示用には暗号化したものを保存する。画面を再読込みしても QR は変わらない。

| PR | 内容 | コミット列の要点 |
|---|---|---|
| **PR-L1-5a** `feat/l1-5a-qr-keyring` | `packages/security` に QR の鍵まわり（`node:crypto` のみ。暗号は自作しない） | C1 unit テスト（payload の形式 `r39x1.ent.<43 文字>`、同じ token は同じ digest、暗号化 → 復号で元に戻る、鍵の版が違うと復号できない、乱数は本番と同じ強度）→ C3 token 生成、lookup digest（HMAC-SHA-256）、保護用の envelope（AEAD）、鍵の版管理、設定の読み込み |
| **PR-L1-5b** `feat/l1-5b-owner-ticket-read` | `API-TKT-001`（一覧）、`API-TKT-002`（詳細）。注文詳細の `entitlements` を埋める | C1 テスト（他人の Ticket は `404`、確定済みの注文の Ticket だけ、ordinal の内部的な意味を出さない）→ C3 所有者条件を SQL に入れる repository → C4 route |
| **PR-L1-5c** `feat/l1-5c-entry-qr-display` | `API-TKT-003`（QR 表示 / 初回発行） | C1 テスト（初回は発行、2 回目以降は**同じ** QR、並列 20 リクエストでも有効な token は 1 件、`USED` / `CANCELED` / `EXPIRED` は `409`、ログとエラー応答に payload が出ない、Rate Limit class `qr_display`）→ C3 初回発行の transaction（partial unique を最後の防御に）→ C4 route |
| **PR-L1-5d** `feat/l1-5d-ticket-checkin-integrity-read` | Ticket / Check-in の整合を読む関数（担当2の L3-5 用） | C1 テスト（`USED` なのに Check-in がない、Check-in があるのに `VALID`、などの不整合を列挙）→ C3 読取り専用の repository 関数 |

- **承認時の確認点:** DB のどの列にも QR の平文がないこと（`DB-TQR-002`）。再読込みで token を作り直していないこと（親計画書の `TQR-TOK-010`・`014`）。鍵は Secret として設定から読み、コード・fixture・ログに実値がないこと。
- **WP 計画で決めること:** envelope のアルゴリズムと鍵の Secret 名（`SPEC-140` / `SPEC-180` が定める）。`API-ADM-TQR-001`（QR の再発行）をここに含めるか（N-5）。

#### L1-6: 入場確認（W6、2 PR）

**これは何をする作業か:** スタッフが QR を読み取り、入場券を「使用済み」にする。**同じ入場券で 2 回入れない**ことが核心。2 台の端末で同時に読んでも、成功は 1 回だけ。

| PR | 内容 | コミット列の要点 |
|---|---|---|
| **PR-L1-6a** `feat/l1-6a-consume-entry-ticket` | `consumeEntryTicket()` | C1 **hot concurrency テスト**（同じ Ticket に 20 並列 → 成功 1、残りは「使用済み」、Check-in は 1 行、Audit は成功 1 行。Audit の書込みが失敗したら Ticket は `VALID` のまま）→ C3 Ticket を `FOR UPDATE` → 状態を再確認 → `VALID → USED` の条件付き更新 → 1 行更新できたときだけ Check-in と Audit を INSERT（同じ transaction） |
| **PR-L1-6b** `feat/l1-6b-staff-entry-checkin-api` | `API-STF-CHK-001` | C1 テスト（**権限の確認が QR の評価より先**: STAFF でない人には QR が正しいかどうかも教えない。形式不正、取消済みの token、目的違い（`krk`）、受付時間外、再送は「使用済み」と既存の記録。body は 4 KiB まで。Rate Limit class `staff_checkin`）→ C4 schema・service（`§37` の 14 手順）・route |

- **承認時の確認点（担当2の確認も要る）:** 並列テストの結果（成功 1）。スタッフへ返す情報が最小限であること。QR の payload がログに出ていないこと。

#### L1-7: 全額返金（W6、4 PR）

**これは何をする作業か:** 管理者が注文を全額返金する。Stripe へ返金を依頼し、結果を記録する。**同じ注文を 2 回返金しない**こと、Stripe の応答が分からないときに**もう一度返金を出さない**ことが核心。

| PR | 内容 | コミット列の要点 |
|---|---|---|
| **PR-L1-7a** `feat/l1-7a-stripe-refund-provider` | Stripe の Refund 作成と代役 | C1 テスト → C3 `createRefund()`（同じ idempotency key、書込みの retry は初回 + 2 回まで。`SPEC-150 §11`） |
| **PR-L1-7b** `feat/l1-7b-refund-request-api` | `API-ADM-PAY-001` | C1 テスト（権限 `recovery.exception.execute`、金額を body で受けない、並列 2 リクエストでも Refund Record は 1 件、返金済みは 2 件目を作らない、結果不明は Review であり再返金しない、Audit が依頼時と結果時の 2 回）→ C3 phase A（Record の作成 / 再利用 + Audit `REQUESTED`）と phase B（結果の保存 + 最終 Audit）→ C4 service（A → **Stripe（外）** → B）・route |
| **PR-L1-7c** `feat/l1-7c-refund-webhook` | `refund.created` / `updated` / `failed` の取込み | C1 テスト（自システムの Record と突合、**システム外で作られた返金は Review**、Order の状態は変えない）→ C4 PR-L1-4c の振り分けに追加 |
| **PR-L1-7d** `feat/l1-7d-reconcile-refund-result` | `reconcileRefundResult()`（調整 A） | C1 テスト（結果不明の Record を**読取りだけ**で照合。`REL-RTY-005`）→ C3 関数本体 |

- **WP 計画で決めること:** 返金と入場券の取消の関係（`SPEC-070 §41`、`SPEC-080 §36`〜`§37`）。返金の成功と権利の取消は別の状態として扱う（`DB-PAY-007`）。取消の transaction をこの WP に含めるかを本文で確認する。
- **checkpoint 2（W6 末）:** L1-5（Ticket / QR）まで通っているか。

---

#### L2-4: Role 管理（W7、2 PR）

**これは何をする作業か:** 管理者が、他の人にスタッフ / 管理者の役割を付けたり外したりする。**管理者が 1 人もいなくなる操作を成立させない**ことが核心。

| PR | 内容 | コミット列の要点 |
|---|---|---|
| **PR-L2-4a** `feat/l2-4a-role-assignment-list` | `API-ADM-ROL-001` | C1 → C3 → C4（固定 query schema、cursor） |
| **PR-L2-4b** `feat/l2-4b-role-grant-deactivate` | `API-ADM-ROL-002`（付与）、`003`（解除） | C1 テスト（同じ役割の二重付与は 1 件、自分自身への ADMINISTRATOR 付与 / 解除は不成立、**最後の管理者の解除を 2 人が同時に試みても 1 人は残る**、解除は次のリクエストから効く、Audit が同じ transaction）→ C3 advisory lock（`app:active-administrator-set`）→ 人数を再評価 → 条件付き更新 → C4 route（Rate Limit class `role_assignment`） |

- **承認時の確認点:** 履歴を DELETE していないこと。権限不足が `403`（fail-closed）。

#### L2-7: 注文・Ticket の管理参照（W7、2 PR）

**これは何をする作業か:** 管理者が注文と入場券を一覧・詳細で確認する。読取りだけ。

PR-L2-7a（`API-ADM-ORD-001`、`002`）、PR-L2-7b（`API-ADM-TKT-001`、`002`）。各 C1 テスト（Capability `orders.manage.read` / `tickets.manage.read`、`SPEC-110 §48.3` の固定 query、未知の query は `400`、sort は仕様の組だけ、応答の最小化）→ C3 → C4 → C5。

- **含めないもの:** `UCR-130-005` の索引（`DEFERRED_NONBLOCKING`。足さない）。

#### L2-5: 公開情報の管理（W8、4 PR、AI 主導）

**これは何をする作業か:** 管理者がイベント情報・FAQ・お知らせ・協賛ロゴを編集し、公開 / 非公開を切り替える。定型だが本数が多いので資源ごとに PR を分ける。

| PR | Operation | 本数 |
|---|---|---|
| PR-L2-5a Event | `API-ADM-CNT-001`、`002` | 2 |
| PR-L2-5b FAQ | `API-ADM-CNT-003`〜`008`、`015` | 7 |
| PR-L2-5c お知らせ | `API-ADM-CNT-009`〜`014`、`016` | 7 |
| PR-L2-5d 協賛ロゴ | `API-ADM-CNT-017`〜`021` | 5 |

各 PR の共通形: C1 テスト（許可された状態遷移 5 本だけが通る、`ARCHIVED → PUBLISHED` の直接遷移は拒否、`expected_updated_at` 不一致は `409`、未知 field は `400`、同じ `Idempotency-Key` の再送は既存結果、公開 / アーカイブは Audit が同じ transaction、Audit に本文を写さない）→ C3 状態と `updated_at` を WHERE に入れた条件付き更新 → C4 schema・service・route（Rate Limit class `admin_mutation`）→ C5。

- **承認時の確認点:** 公開状態を任意の値で `PATCH` できないこと（命令用の subresource だけ）。hard delete がないこと。Logo の URL が外部 HTTPS のみ。
- **調整 C を発動した場合:** この WP と L2-6、L2-4 は担当2へ移る。migration と契約の所有は担当1のまま。

#### L2-6: 販売設定の管理（W8、PR-L2-6）

**これは何をする作業か:** 管理者が入場券の価格・販売期間・定員・購入上限・販売の一時停止を変更する。**定員を、すでに押さえられている数より小さくできない**ことが核心。

`API-ADM-ENT-SALES-001`〜`003`。C1 テスト（`sales_capacity < held + committed` は `422`、購入と同時に定員を下げても過販売にならない、既存の注文の価格は変わらない、`held_quantity` / `committed_quantity` を body で受けない、Audit に変更 field 名と前後の counter）→ C3 Offering を `FOR UPDATE` → 再評価 → 条件付き更新 → C4 → C5。

#### L2-8: Rate Limit の仕上げと観測性（W9）

**これは何をする作業か:** staging で確かめた事実（Railway の proxy 段数、Redis の設定）を Rate Limit の設定に反映し、監視用の metric を外へ出す。

内容が外部事実（Issue #42〜#45、担当2が W1〜W2 に確認）と親計画書 O-4（OpenTelemetry SDK への置き換え時期）に依存するため、**PR の分割は WP 計画書で確定する**。想定は (a) #42・#45 の結果の反映、(b) Rate Limit の exporter、(c) OpenTelemetry の導入、(d) Better Stack 構成の生成、の 4 本。(c)・(d) は metric 名や label を変えない（`SPEC-160` の taxonomy 変更は禁止事項）。

---

### Test plan

テストは WP ごとに tester が作る。本書は PR の C1 に何を入れるかを各 WP に書いた。共通の方針は親計画書の §Test plan に従い、次を追加する。

| 項目 | 方針 |
|---|---|
| 置き場所と名前 | `tests/{unit,api,db,integration,security}/<WP>-<主題>.test.ts`。既存の `foundation-*` に追記しない（WP 単位でファイルを分け、PR 同士の衝突を減らす） |
| TC ID | `SPEC-170` に既存の TC がある場合はそれを使う（例: `TC-API-004-001`〜`004` は Cart、`TC-API-006-001`〜`005` は Logo）。なければ `SPEC-170 §9` の契約に従って追加し、manifest に登録する |
| 事後条件 | C1 のテストは「HTTP 応答」だけでなく、**DB の行数と状態**（例: 確定後は Order = `CONFIRMED`、Ticket n 件、Allocation = `COMMITTED`、counter 移動 1 回、通知依頼 1 件、Receipt = `PROCESSED`）、**Stripe への呼出し回数とキー**、**Audit の行**を確かめる |
| hot concurrency（G10）が必須の PR | PR-L1-2c、PR-L1-4b、PR-L1-5c、PR-L1-6a、PR-L1-7b、PR-L2-4b、PR-L2-6 |
| 実 PG17 が必須 | migration の全 PR、repository の全 PR。設定がなければ skip ではなく失敗 |
| 時刻と乱数 | 注入した Clock / Random を使う（販売期間、支払期限 30 分、QR token）。本番の乱数の強度をテスト都合で下げない |
| 代役と fault | Stripe の代役と fault point は `tests/harness/providers`（PR-L1-3a で追加、L1-4・L1-7 で拡張）。本番 SDK を monkey-patch しない |
| 禁止 | skip / quarantine、期待値を実装に合わせる書き換え、retries の追加 |

---

### Verification plan

PR ごとに、ルートから次を順に実行する（`SPEC-180 §43`）。

```sh
pnpm lint
pnpm typecheck
pnpm check:boundaries
pnpm validate:traceability
pnpm validate:migrations
pnpm test:unit
pnpm test:backend
pnpm build:backend
pnpm secret-scan --build-dir dist --require-build
```

- `pnpm test:backend` は実 PG17（port 5432、検証済み TLS、合成 CA、`TEST_DATABASE_URL` / `TEST_DATABASE_CA`）が要る。#46 のマージ後は Rate Limit のテストに実 Redis も要る（CI と同じ major。Issue #44）。
- 担当1の PR は Web を変えないので `pnpm test:e2e` は原則不要。`packages/api-contract` の変更が `apps/web` の型に影響する場合だけ `pnpm --filter @off-r39x/web typecheck` と E2E を追加する（E2E は直列）。
- **実行できない検証は「未実行」と理由・公開への影響を報告する。** 想定されるもの: Windows の手元での `test:backend` の一部（CI を正とする）、実 Neon を使う互換性確認（担当2の staging 待ち）、G9 Provider Contract Smoke（非本番の Stripe credential が要る）、スタック中の PR の CI。
- 最初の gating failure と修正後の clean run を分けて記録する（`DEV-TST-010`）。
- マージ後に `dev` で CI が緑であることを確認してから次の PR をレビューに出す。

---

### Open issues

推測では決めない。**最優先は PR-SPEC-RELSCOPE のマージ（N-1）**。親計画書の O-1〜O-11 は引き続き有効で、ここには本書の作成で新しく分かったことだけを書く。

| # | 内容 | 根拠 | 影響 | 推奨する扱い |
|---|---|---|---|---|
| N-1 | orders 系の表が Karaoke / Goods の表を外部キーで参照している | `SPEC-100 §17`、`§25`、`§42`、`§43` | L1-1 | **決定済み（v3）: 簡易スコープ内。** 全 12 表を作り、migration は 9 本の並びにする。残るのは PR-SPEC-RELSCOPE（別文書 §3 の R-1〜R-8）の決定とマージ。**W2 の PR-L2-2 に間に合わせるため、W1 中のマージが目標** |
| N-2 | S0-5 の表は S0 の時点で作れない（orders、entry_tickets への外部キー） | `SPEC-100 §42`、`§43` | 親計画書の S0-5 の完了条件を変える | **決定済み（v2）。** 型を PR-S0-5、表を PR-L1-1c、Ticket の表を PR-L1-1b に前倒し。親計画書の S0-5 の記述は次の改訂で合わせる |
| N-3 | Transport Idempotency の replay 記録の保存先が仕様にない | `SPEC-110 §18`、`SPEC-170 §28` が保存を前提にする一方、`SPEC-100` に対応する表がない。`SPEC-140`・`SPEC-150` はキーワード検索で保存先の定義が見つからなかった（本文は未読） | `409 IDEMPOTENCY_KEY_REUSED` を返せるか | **UCR にする（v2 で決定）。** PR-SPEC-IDM → PR-S0-3d。仕様で決めることは「仕様 PR: UCR 2 本」の表 |
| N-4 | Event と Entry Offering の最初の行を作る方法がない | `SPEC-110 §46`、`§48.1` に作成の Operation がない | staging / 本番で公開 API が返す行がない | **UCR にする（v2 で決定）。** PR-SPEC-SEED → PR-SEED |
| N-5 | 親計画書でどの WP にも入っていない作業 | (a) `API-ADM-TQR-001`（QR の再発行。`SPEC-110 §45`）、(b) 初期 Administrator の bootstrap（`SPEC-150 §20`。通常 API の外）、(c) `API-ORD-002`（支払前の取消）、(d) 支払期限切れの解放の repository 関数 | 抜け | (a) は L1-5 に PR-L1-5e として追加、(c)・(d) は本書で PR-L1-2e に入れた。(b) は担当1が repository 関数、担当2が運用手順（`SPEC-180`）とする案。**利用者の判断が要る** |
| N-6 | `400 WEBHOOK_SIGNATURE_INVALID` が共通エラー表にない | `SPEC-110 §32` は署名不正にこのコードを使うが、`§21` の表にない。現行の `errorStatuses` にもない | PR-L1-4a の応答 | Webhook は Stripe 向けで共通封筒の対象外という解釈もありうる。WP 計画で `SPEC-140` を確認し、矛盾なら UCR |
| N-7 | `fix/db-retry-55p03-http-errors` に PR がない | 仕様 #40 は `dev` にマージ済み、実装は未取込み | L1 の transaction retry が旧仕様のまま | PR-S0-0c として W1 に取り込む（本書 S0-0 手順 4） |
| N-8 | #41 / #46 がともに `CHANGES_REQUESTED`。#41 は 6 回のレビュー往復 | PR の状態 | S0-1 の開始が遅れる | `packages/db` だけを触る PR-S0-2、PR-S0-4、PR-L2-2 を先行する（本書の「逃げ道」） |
| N-9 | cursor の署名鍵、QR の保護鍵の Secret 名と置き場所 | `SPEC-110 §12`、`SPEC-100 §25` は `SPEC-140` / `SPEC-180` に委譲。未読 | PR-S0-3b、PR-L1-5a | WP 計画で確認。Secret 一覧になければ UCR |
| N-10 | Cart と照会の body が `GOODS` / `KARAOKE` を受け付ける | `SPEC-110` `API-PUR-CART-001`、`API-PUR-ELG-001` | PR-L1-2b、2d の応答 | **方針は決定済み（v3）:** 通常の販売条件の再検証で不成立にする。細部は別文書 R-4・R-5 として PR-SPEC-RELSCOPE で確定 |
| N-11 | `test:backend` の既知の失敗 2 件の原因が未調査 | 親計画書の現状表 | 以降の全 PR で「緑」の判定が曖昧になる | S0-0 手順 5 で CI の結果を確認し、落ちるなら Issue 化 |
| N-12 | PR の本数は約 64 本（仕様 PR 3 本、PR-GK 6 本を含む） | 本書の PR 一覧 | スケジュール | **レビューは 1〜2 往復を前提にする（v2 で決定）。** 前提を保つ運用は §1.3。W3 末の checkpoint 1 で 1 本あたりの所要日数と往復回数を実測し、前提から外れていれば PR の束ね方を見直す |
| N-13 | 仕様 PR 3 本（PR-SPEC-IDM、PR-SPEC-SEED、PR-SPEC-RELSCOPE）が W1 に重なる。親計画書は担当1の W1 を #41・#46 と S0 の開始に充てている | 本書の PR 一覧 | 担当1の W1 の負荷 | 仕様 PR は planner が下書きし、利用者が選択肢を決める形にして担当1の作業を抑える。PR-SPEC-RELSCOPE を最優先（L1-1 を止めるため）、次に PR-SPEC-SEED、PR-SPEC-IDM の順 |
| N-14 | **メール Provider の変更（ZeptoMail）** | 利用者の決定（2026-11-17）。`docs/release/mail-provider-zeptomail.md` | `SPEC-120` を中心に約 300 箇所の記述が Resend 前提。Provider 側の冪等性・照会・Webhook が確認できない | **PR-SPEC-MAIL を W4〜W5 に出す。** 担当1の W1〜W5 に仕様 PR が 4 本になるため、planner の下書き + 運営者の決定で担当1の時間を抑える。通知の Provider 依存テーブル（`email_delivery_*`、`email_provider_webhook_receipts`）は L3-1（W6）で作るので、PR-L1-1c（`notification_requests`、`consistency_review_cases`）は影響を受けない |

---

<a id="owner2"></a>

## 担当2（フロントエンド + L3）作業手順書 — PR 粒度版

Revision history:
- v1 2026-11-18: 初版。親計画書 `20261112-backend-work-plan-plan-b.md`（以下「親計画書」）の担当2の WP（W-1〜W-7、L3-1〜L3-8）と ZeptoMail の技術確認（M-SPK）を、週・PR・完了条件の単位に分けた。週と節目は `docs/release/release-schedule.md`、共通の運用は `docs/release/release-runbook.md` §0 と §3 に合わせた。

> **この文書の位置づけ**
> - 担当2の作業を、**どの順で・どの PR に分けて・何をもって完了とするか**まで具体化したもの。親計画書と手順書（`release-runbook.md`）を置き換えない。
> - PR の分け方は**案**。各 WP の着手時に planner が作る **WP 計画書**で、Rule ID・TC ID・PR の境界を確定する（G-a）。
> - 担当1の手順書（`20261113-backend-owner1-work-procedure.md`）と対になる。用語・運用規約・承認ポイントは担当1の手順書 §0.2・§1 と共通で、本書では担当2に固有の点だけを書く。
> - `ref/` は `.gitignore` 対象。Secret、実在のメールアドレス、実ドメインは書かない（ドメインの例は `example.com`）。
> - **仕様と本書が食い違ったら仕様が正**（`docs/specs/`）。

---

### 0. 最初に読むところ

#### 0.1 担当2の役割

| 領域 | 内容 | 主な WP |
|---|---|---|
| 環境と配備 | Cloudflare Pages / Access、Railway、Neon（staging・production）の枠、デプロイ CI、本番公開の作業 | W-1 / L3-8、W-7、リリース |
| 外部事実の確認 | Railway・Redis（#42〜#45）、Neon Auth（#47〜#49）、ZeptoMail（spike S-0〜S-9） | W-1、M-SPK |
| Web | 実 API・Neon Auth への接続、公開ページ、購入導線、マイページ、管理画面、スタッフ入場確認画面 | W-2〜W-7 |
| L3（裏側の処理） | Email Worker と ZeptoMail adapter、通知の Webhook 取込み、スケジューラと照合ジョブ、Consistency Review、バックアップ | L3-1〜L3-7 |

#### 0.2 決定済みのことと、残る判断（2026-11-18 時点）

| # | 内容 | 状態 |
|---|---|---|
| — | メール Provider は **Zoho ZeptoMail**（Resend から変更） | 決定（2026-11-17）。設定名・Webhook の path・購読 event は **PR-SPEC-MAIL（W5 末マージ目標）** で確定する。それまで `RESEND_*` の設定に ZeptoMail の値を入れない |
| M-1 | 送信結果が不明なときの扱い | 決定: 案 A（再送せず、未解決は Review）。照会の手段は spike（S-7）の結果で PR-SPEC-MAIL に反映 |
| M-5 | Rate Limit の class ID | 決定: 案 A（`resend_webhook` と値を維持）。改名の作業（M-RL）は不要 |
| M-6 | Webhook の署名鍵の入れ替え | 決定: ②。S-6 で入れ替え直後の挙動を記録する |
| M-3 | ZeptoMail の Data Center | **未決（運営者）** |
| §6.1 | PR-SPEC-MAIL が遅れたときの再判定 | **未決（運営者）**。W3 末に担当2の残工数の見積りが入力になる（§5） |
| 案 A | 公開ページの実 API 接続（W-3）は M2（W3 末）に置く | 決定（2026-11-17）。前提は PR-L2-3・PR-SEED のマージ |
| 調整 C | W3 末に PR-L1-1a が未マージなら、L2-4・L2-5・L2-6 の API を担当2へ移す | W3 末のチェックポイントで判定 |
| O-11 | 管理画面の最小構成 | 未決。W-6 の WP 計画書で確定する（ロードマップ §0 の最小構成が前提） |
| O-5 | R2 のトークン権限を Put / List に絞れるか | 未確認。絞れない場合は UCR 候補（L3-7） |

#### 0.3 用語解説（担当1の手順書 §0.2 に加えて）

| 用語 | 意味 |
|---|---|
| UI mock | 実 API なしで画面を動かす仕組み（`VITE_UI_MOCK=1`）。`/dev/scenarios` で結果を切り替える。**実 API 接続後も残す**（`e2e-ui-mock` の土台） |
| port / factory | 画面のロジック（features）が API や認証を呼ぶための窓口（port）と、その実体を作る関数（factory）。mock と real を factory で切り替える。**非 mock の factory は現在 fail-closed（例外を投げる）** |
| Hono RPC の型共有 | API の型定義を Web 側でそのまま使い、呼び出しの形のずれをコンパイル時に検出する仕組み |
| Direct Upload | Git 連携ではなく、CI がビルド済みのファイルを Cloudflare Pages へ送る方式。品質ゲートを迂回させないために使う |
| Cloudflare Access | staging と preview を運営メンバー以外に見せないための認証。**本番の公開ドメインには付けない** |
| `release-manifest.json` | 1 回のリリースで使う成果物（Web の output hash、API の OCI digest、migration の一覧）を固定する記録 |
| OCI digest | コンテナイメージの内容から決まる識別子。staging と本番で同じ digest を使うことで、検証したものと同じものを出す |
| Agent（ZeptoMail） | 送信の単位。Token・SMTP password・Webhook の鍵が Agent ごと。環境と用途（業務 / Neon Auth）で分ける |
| spike | 実装の前に、外部サービスの実挙動を小さく試して事実を確定させる作業 |
| claim / lease | Worker が処理する行を「自分が担当中」と印を付けて取ること（lease は担当の有効期限、120 秒）。Worker が落ちても期限切れで他が拾える |
| tick / cadence | スケジューラが起きる間隔（15 秒）と、各照合を実行する周期。**周期を丸めない**（`INF-WRK-004`） |
| drain | 停止の前に新しい仕事を受け付けず、手持ちを片付けること |
| restore リハーサル | バックアップから実際に復元できるかを試す作業 |

---

### 1. 運用規約（担当1と共通。担当2に固有の点）

ブランチ・コミット・PR の大きさ・承認ポイント（G-a〜G-d）・agent の回し方は、担当1の手順書 §1 と `release-runbook.md` §0 に従う。担当2に固有の点は次のとおり。

1. **Web の境界を守る。** features は API / auth の port だけを使い、`src/mock/` を直接 import しない。presentation は features・mock・provider hook を import しない。`<main>` は root layout の 1 つだけ。DOM・アクセシブルネーム・port の形を変える前に、該当する `tests/contracts/*.md` を読む（`AGENTS.md §3`）。
2. **mock と real は切り替えられる状態を保つ。** 実 API 接続の PR でも `e2e-ui-mock` を壊さない。mock を有効にしたビルドは `APP_ENV` が `development`・`staging`・`test` のときだけ通る（この guard を迂回しない）。
3. **Infrastructure の変更を feature の PR に混ぜない**（`SPEC-190 §33`）。L3-7・L3-8 は feature の WP と別 PR にする。
4. **ブラウザの表示を権威にしない。** Checkout の戻り（redirect）を購入確定として扱わず、API の状態を読む（`PAY-BRW-002`・`003`）。価格・権限・決済結果はクライアント側で決めない。
5. **Provider 呼出しの間に DB transaction を開かない。** 結果不明は照合で解消し、やみくもに再送しない（`SPEC-070`、`SPEC-150`）。
6. **外部事実の確認結果は Issue に記録する**（#42〜#45、#47〜#49）。値は Secret・実アドレスを伏せる。
7. **クリティカル領域の相互確認。** 担当1の L1-2〜L1-6 は、PR 作成（G-b）の前に担当2が reviewer の結果を確認する。担当2の **L3-4（決済系の照合）** は担当1が確認する。
8. E2E（`pnpm test:e2e`）は `127.0.0.1:3100` を専有する。`start:mock` や他の E2E と同時に走らせない。

---

### 2. 全体の順序と PR 一覧

週は `release-schedule.md` §3 の目安。PR の ID は本書での呼び名（案）で、GitHub の番号ではない。「PR なし」は環境の操作・確認で、結果を Issue か記録に残す。

| 週 | ID | 内容 | 依存 |
|---|---|---|---|
| W1 | ENV-1（PR なし） | 環境の枠: Pages（staging / production、Direct Upload）、Railway（`api`・`email-worker`・`reconciliation-worker`・Redis）、Neon（staging） | 運営者のアカウント作成 |
| W1〜W2 | ENV-2（PR なし） | **#42〜#45 の外部事実**（forwarded header と `TRUSTED_PROXY_HOPS`、Redis の TLS・バージョン・`noeviction` / `maxmemory`） | ENV-1 |
| W1〜W2 | ENV-3（PR なし） | Cloudflare Access で staging と preview を保護し、**全到達経路**を検証 | ENV-1、運営者のドメイン |
| W1〜W2 | ENV-4（PR なし） | **Neon Auth の実機確認（ブラウザ側）**: 登録・ログイン・reset・Logout、Cookie、CSRF、Origin / CORS、Safari、4 認証方式（#47〜#49） | ENV-1 |
| W1〜W2 | ENV-5（PR なし） | ZeptoMail の **staging 用 Agent 2 つ**（業務 / Neon Auth）と Neon Auth の SMTP 設定（= S-2） | 運営者の ZeptoMail 審査 |
| W1〜W2 | PR-L3-8a | デプロイ CI（1）: build と `release-manifest.json`、artifact identity の検証 | — |
| W2 | PR-L3-8b | デプロイ CI（2）: migration の順序（全 9 本）と staging への適用。初期データの投入が deploy 手順に入るかは PR-SPEC-SEED の結論に従う | PR-L3-8a、#58（PR-SPEC-SEED） |
| W2 | PR-L3-8c | デプロイ CI（3）: Pages Direct Upload、`_headers` の実機確認（#31）、Access の Service Token による staging smoke | PR-L3-8a、ENV-3 |
| W2 | M-SPK（S-0〜S-2） | **S-0: Webhook の検証用受信先**（業務 API とは別。Verify 200）、S-1: 最小の送信、S-2: Neon Auth の SMTP | ENV-5 |
| W2 | PR-W-2a | API client を実 API へ接続（非 mock の factory、Hono RPC の型共有） | #59（PR-S0-1b）、PR-S0-3a |
| W2 | PR-W-2b | Auth port を Neon Auth へ接続（非 mock の factory）。**fail-closed を維持** | ENV-4 |
| W3 | M-SPK（S-3〜S-9） | `client_reference`、重複、Webhook、署名と鍵の入れ替え、Email logs、bounce、制限。**記録を W3 末（12/4）に担当1へ渡す** | S-0 |
| W3 | PR-W-3a | 公開ページ（Event、FAQ、お知らせ、Entry 販売）を実 API へ（**M2**） | PR-L2-3、PR-SEED、PR-W-2a |
| W3〜W4 | PR-L3-3 | スケジューラ基盤（15 秒 tick、advisory lock、due 判定、last-success metric） | PR-L1-1a |
| W3〜W5 | PR-W-4a〜4b | 購入導線（Cart → Checkout 開始 / 購入状況）。mock で先に作り、API の到着に合わせて接続 | PR-L1-2c・2d、PR-L1-3b |
| W4〜W6 | PR-W-5 | マイページ（Order / Ticket / QR 表示） | PR-L1-2d、PR-L1-5b・5c |
| W4〜W9 | PR-W-6a〜 | 管理画面（W4 に枠、W5 に注文、W6 に返金・Ticket、W7〜W9 に公開情報・販売設定・Role・通知・Consistency Review） | 担当1の管理 API（L2-4〜L2-7、L1-7） |
| W6 | PR-L3-1a | **ZeptoMail adapter の新設**（`packages/providers/zeptomail`）、`resend` の撤去、設定名の置換、`SPEC-120 §40` の表の草案 | **PR-SPEC-MAIL のマージ** |
| W7 | PR-L3-1b | Email Worker（claim / lease 120 秒、リトライ、購入確認メール、`reconcileNotificationUnknownResult()`） | PR-L3-1a、PR-L1-1c、PR-S0-5 |
| W7 | PR-L3-2a〜2b | ZeptoMail Webhook の取込み（署名検証、dedupe）、通知の管理参照、`API-ADM-REC-006` | PR-L3-1a |
| W8 | PR-W-6x | スタッフ入場確認画面、Role 管理画面 | PR-L1-6、PR-L2-4 |
| W7〜W8 | PR-W-3b | Goods（一覧・詳細）と Karaoke（販売案内・日別・枠詳細）の画面を実 API へ | PR-GK-4、PR-GK-5 |
| W8 | PR-L3-4 | 照合ジョブ（決済系）: Order `PREPARED`、Checkout `UNKNOWN`、`AWAITING_PAYMENT`、Refund、Webhook 再試行 | PR-L3-3、PR-L1-3d（`reconcile*` の型） |
| W8 | PR-L3-5 | 照合ジョブ（権利・整合系）: Entitlement、Ticket / Check-in、QR key migration、通知欠落 | PR-L3-3、PR-L1-5d |
| W9 | PR-L3-6a〜 | Consistency Review と Recovery の endpoint・画面 | PR-L1-1c、PR-L3-4・5 |
| W10 | PR-L3-7a〜 | バックアップ（`backup-export`、R2、age 暗号化）、`audit-retention-purge`、`alert-canary`、restore リハーサル | 運営者の R2 |
| W10 | PR-W-7 | 実 API 向け E2E、Pages の本番設定、CSP・保護 header | 各画面の接続 |
| W11 | （検証） | **G9 の ZeptoMail 部分**、staging 総合、本番環境の構築、migration の予行 | 全 WP |
| W12〜W13 | （リリース） | 本番の Secret の投入、ロールバックの確認、本番デプロイ、観察 10 分 | 運営者の承認 |

**クリティカルパス（担当2）:** L3-8（環境・CI）→ W-2 / W-3 → W-4 / W-5 → L3-1 → L3-2 → L3-4 / L3-5 → L3-6 → L3-7。
**W6〜W8 が最も詰まりやすい**（PR-SPEC-MAIL が遅れると L3-1・L3-2 が後ろへずれ、調整 C を発動すると L2-4〜L2-6 の API が加わる）。

---

### 3. WP ごとの手順

#### W1〜W2: 環境と外部事実（ENV-1〜5、M0〜M1）

**これは何をする作業か:** 実装したものを流す場所（staging）を作り、仕様が前提にしている外部サービスの挙動を実機で確かめる。ここで分かった事実は、担当1の実装（L2-8 など）と本番公開の可否に直結する。

| 順 | 作業 | 完了条件 |
|---|---|---|
| 1 | Pages（staging / production）、Railway（`api`・`email-worker`・`reconciliation-worker`・Redis）、Neon（staging、`aws-ap-southeast-1`、PostgreSQL 17）の枠を作る。Redis に public domain / TCP proxy を付けない | staging にデプロイできる状態 |
| 2 | **#42**: Railway ingress の forwarded header の段数と `TRUSTED_PROXY_HOPS`。**#44**: Redis の実バージョンと CI の Redis major の一致。**#45**: `noeviction` / `maxmemory`。#43（TLS）は非ブロッカー | 結果を各 Issue に記録。**#42・#44・#45 は Production promotion のブロッカー** |
| 3 | Access で staging と preview を保護。未ログインで `staging.example.com`、staging の `*.pages.dev`、preview のハッシュ URL、branch alias、production プロジェクトの preview がすべて遮断されること。production の公開ドメインは Access なしで開くこと | 全経路の確認結果を記録 |
| 4 | Neon Auth の実機確認（ブラウザ側）: 登録・ログイン・パスワード reset・Logout、Cookie の属性、CSRF、Origin / CORS、Safari、4 認証方式 | 観測結果を #47〜#49 に記録。差異があれば担当1が UCR と中継の修正を行う |
| 5 | ZeptoMail の staging 用 Agent（業務 / Neon Auth）を作り、Neon Auth の SMTP を設定（`smtp.zeptomail.com`、Neon の設定は毎回完全な内容を渡す） | 確認メール・Email OTP・Magic Link が**合成の受信先**に届く（S-2、**M1**） |

- 本番用の Secret を staging に置かない。staging の Agent からは承認済みの送信先にしか送らない（`INF-PRV-003`）。
- Secret の値は直接 Railway の Sealed Variables / GitHub Environment Secrets / Neon の保護設定へ入れる。チャット・Issue・PR・スクリーンショットに貼らない。

#### L3-8: デプロイ CI（W1〜W2、3 PR 案）

**これは何をする作業か:** 「テストを通ったものと同じものを、決まった順序で staging（後に本番）へ出す」仕組みを作る。手作業のデプロイや Git 連携の自動デプロイで品質ゲートを迂回しないためのもの。

| PR | 内容 | 完了条件 |
|---|---|---|
| PR-L3-8a | Web の build と API の OCI image を作り、`release-manifest.json`（output hash、digest、migration 一覧）を固定。デプロイ前に identity を検証 | manifest と実成果物の不一致で止まる |
| PR-L3-8b | migration の適用手順（全 9 本、番号順、expand-only、lock）。初期データの投入の扱いは PR-SPEC-SEED（#58）の結論に従う | `SPEC-180 §45.1` の順序で staging に流せる |
| PR-L3-8c | Pages Direct Upload（Access 保護の preview → 確認 → production branch）、`_headers` の実機確認（#31）、Service Token による staging smoke | staging の Web と API が同じ manifest から出る |

- Cloudflare の API トークンは環境別。production のトークンは production プロジェクトの deploy だけ（`SPEC-180 §68`）。
- `dist/_headers` の方針（protective header は `/*`、hash 付き asset だけ cache を外す）を変えない（`AGENTS.md §5`）。

#### M-SPK: ZeptoMail の技術確認（W2〜W3、PR なし）

**これは何をする作業か:** ZeptoMail が仕様の前提（二重送信の扱い、結果の照会、Webhook の署名）を満たすかを実機で確かめ、PR-SPEC-MAIL（担当1が W4 に起票）の材料にする。

- staging の Agent と**合成の宛先**だけを使う。Webhook の spike は **S-0 の検証用受信先にだけ登録**し、業務 API には登録しない。
- 確認項目と合格基準は `docs/release/mail-provider-zeptomail.md` §4（S-0〜S-9）。特に次の 3 点が判断を左右する。
  1. 同じ内容を 2 回送ったときに重複が抑止されるか（S-4）。
  2. Webhook の署名の仕組み、Delivered の payload、**鍵を入れ替えた直後の配信の署名**（S-5、S-6）。
  3. Email logs API で `client_reference` / `request_id` を使って照会できるか（S-7）。
- 記録（日付、環境、確認した値の範囲。Secret と実アドレスは書かない）を **W3 末（12/4）に担当1へ渡す**（**M-SPK**）。遅れる場合は W3 末のチェックポイントで担当1と運営者に知らせる。

#### W-2: API client と Auth port の実接続（W2、2 PR 案）

**これは何をする作業か:** いまは mock でしか動かない画面を、本物の API と Neon Auth につなぐ入口を作る。

- PR-W-2a: 非 mock の API client factory（Hono RPC の型共有）。#59（PR-S0-1b）で route のファイルが分かれた後に着手する。エラー封筒（PR-S0-3a）の形に合わせる。
- PR-W-2b: 非 mock の Auth port（Neon Auth）。ENV-4 の観測結果を前提にする。
- 完了条件: staging で登録 → ログイン → `GET /api/v1/self/principal` が通る。**設定が欠けたときは fail-closed**（例外で止まる）のまま。mock / real の切り替えと `e2e-ui-mock` を維持。

#### W-3: 公開ページを実 API へ（W3 と W7〜W8、2 PR 案）

- PR-W-3a（W3、**M2**）: Event、FAQ、お知らせ、Entry 販売。PR-L2-3（公開読取 6 本）と PR-SEED（初期データ）のマージ後。
- PR-W-3b（W7〜W8）: Goods（一覧・詳細）と Karaoke（販売案内・日別・枠詳細）。PR-GK-4・GK-5 の後。目安 2〜3 日（未検証）。Goods / Karaoke は**販売停止の状態で表示**する（`UCR-RELSCOPE-001`）。

#### W-4: 購入導線（W3〜W5）

- Cart → Checkout 開始 → 購入状況。**Checkout からの戻りを確定として扱わず、API の状態を読む**（`PAY-BRW-002`・`003`）。
- Goods / Karaoke の購入ボタンは、購入可否の照会の結果（販売停止）で無効にする。
- 完了条件: `e2e-ui-mock` と実 API 向けの E2E。staging で Stripe（テストモード）の決済 → Ticket まで結合する（W5、**M3**）。

#### W-5: マイページ（W4〜W6）

- Order / Ticket / QR の表示。QR は API が返したものを表示するだけで、Web で生成・保存しない。
- 完了条件: E2E（mock と実 API 向け）。

#### W-6: 管理画面とスタッフ入場確認画面（W4〜W9）

- W4 に枠（ルーティング、Capability による表示の出し分け）、W5 に注文、W6 に返金・Ticket、W7〜W9 に公開情報・販売設定・Role・通知・Consistency Review、W8 にスタッフ入場確認画面と Role 管理画面。
- 表示の出し分けは Capability に従う。**画面で隠すことを権限の代わりにしない**（認可は API 側）。
- 管理画面の最小構成（O-11）は W-6 の WP 計画書で確定する。規模の見積りを W3 末までに出す（§5）。
- 調整 C を発動した場合は、L2-4・L2-5・L2-6 の API も担当する。

#### L3-3: スケジューラ基盤（W3〜W4）

- 15 秒 tick、advisory lock（`r39x:recon:<key>`）、DB の述語から毎 tick で due を再発見、`r39x_reconciliation_last_success_unixtime`。
- 完了条件: drain 中は新しい batch を始めない。cadence を丸めない（`INF-WRK-004`）。Reliability + Recovery + Integration の各 suite。

#### L3-1: ZeptoMail adapter と Email Worker（W6〜W7、PR-SPEC-MAIL のマージ後）

- PR-L3-1a（W6）: `packages/providers/zeptomail` の新設（現行 `resend` は 169 行。`Idempotency-Key` 前提を外した再設計）、`packages/providers/resend` の撤去、`EmailRequest.key`・`EmailLookup` の見直し（M-1 の決定）、`packages/config` の設定名の置換、secret-scan・tooling・traceability（map 6 件 + manifest 2 件）の追随、`SPEC-120 §40` の表の草案（**採番は担当1**）。完了条件: provider double で timeout・5xx を再現できる。
- PR-L3-1b（W7）: Email Worker（claim / lease 120 秒、リトライ、購入確認メール、`reconcileNotificationUnknownResult()`）。`notification_requests` の表は PR-L1-1c で作られる。完了条件: **Provider 呼出し中に DB transaction を開かない**、`FOR UPDATE SKIP LOCKED`。
- PR-SPEC-MAIL が遅れた場合は、Provider に依存する部分だけを後ろへずらし、通知の生成と L3-3 は進める（§5）。

#### L3-2: ZeptoMail Webhook の取込み（W7）

- 署名検証は **raw body のまま**（URL decode するのは header の `s` だけ。S-6 の結果に従う）。同じ `webhook_request_id` を 1 回だけ処理する。Webhook は補助情報で、購入の確定根拠にしない。
- 通知の管理参照（`API-ADM-EML-*`）、`API-ADM-REC-006`。path と購読 event は PR-SPEC-MAIL の決定に従う（Open・Click は購読しない）。

#### L3-4・L3-5: 照合ジョブ（W8）

- L3-4（決済系）: Order `PREPARED`、Checkout `UNKNOWN`、`AWAITING_PAYMENT`、Refund、Webhook 再試行。`reconcile*` の引数と戻り値は PR-L1-3d のレビュー時に型で合意する（**合意前に本実装へ入らない**）。**クリティカル領域**なので、PR 作成前に担当1が reviewer の結果を確認する。
- L3-5（権利・整合系）: Entitlement の完全性、Ticket / Check-in の整合、QR key migration、通知の欠落。Karaoke / Goods 向けの照合は対象外（行が存在しない）。
- advisory lock は最終防御ではない（担当1の repository 側が担保する）。

#### L3-6: Consistency Review と Recovery（W9）

- `API-ADM-REC-*` の endpoint と画面。`recovery.exception.execute` を任意 SQL にしない（`API-REC-001`）。
- 範囲を絞る必要が出たら、削る前に UCR の要否を確認する（Recovery の機能を削るなら仕様 PR）。

#### L3-7: バックアップと運用ジョブ（W10）

- `backup-export`（R2、age 暗号化）、`audit-retention-purge`、`alert-canary`（Healthchecks.io）、restore リハーサル。
- age の**復号用の秘密 identity は CI・Railway に置かない**（運営者のオフライン保管庫）。R2 の書き込み権限を Put / List に絞れるか確認（O-5）。
- 完了条件: 日次の成功条件、週次の drift check、restore リハーサルの記録。

#### W-7: 実 API 向け E2E と本番の Web 設定（W10、**M6**）

- 実 API 向けの E2E、Pages の本番設定、CSP・保護 header の検証。完了条件: 該当する journey が通る。

#### W11〜W13: 総合検証と本番公開

| 週 | 作業 | 完了条件 |
|---|---|---|
| W11 | **G9 の ZeptoMail 部分**（非本番の credential、保護された CI）、staging 総合検証、本番環境の構築、migration の予行 | 予行の記録、`release-manifest.json`（**M7**） |
| W12 | 本番の Secret を Sealed Variables へ（運営者の承認後）、ロールバック対象（Pages の deployment、Railway の digest）の確認 | `secret-scan --require-build` が OK |
| W13 | `release-runbook.md` §4.3 の担当2の手順: backup の新しさの確認、設定・Secret・環境 identity の dry validation、Railway の API（同じ digest）→ Email Worker → Reconciliation Worker、`production-business` の Webhook の確認、Access 保護の preview へ Direct Upload → 検証 → **運営者の承認後**に production、post-deploy smoke、**観察 10 分** | release accepted（**M8**） |

- **Web を先に切り替えて新しい API の契約だけを要求しない**（`INF-DEP-003`）。
- ロールバックで Provider の副作用（決済・返金・メールの受理・入場確認）を「なかったこと」にしない。

---

### 4. 担当1との受け渡し点

| 時期 | 担当1 → 担当2 | 担当2 → 担当1 |
|---|---|---|
| W2 | PR-S0-1b（#59）のマージで共通ファイル（`app.ts` など）の編集を解禁。PR-S0-5 の**通知 enqueue と Review 起票の型**（担当2がレビューして合意） | #42〜#45 の結果（L2-8 の入力）、#47〜#49 の観測結果（UCR の入力） |
| W3 | PR-L2-3・PR-SEED（W-3 の前提）、PR-L1-1c の通知・Review の表（L3-1b の前提） | **spike の記録（12/4）**、管理画面の規模の見積り |
| W4 | PR-L1-2e の `releaseOrderResources()` の型 | PR-SPEC-MAIL の草案へのコメント |
| W5 | PR-L1-3d の `reconcile*` の型（L3-4 の前提）、PR-SPEC-MAIL のマージ | L1-2〜L1-6 の reviewer 結果の確認 |
| W6 | `SPEC-120 §40` の表の採番 | `SPEC-120 §40` の表の草案（L3-1a） |
| W8 | — | L3-4 の reviewer 結果の確認を依頼 |

---

### 5. チェックポイントで担当2が出すもの

| 時点 | 出すもの | 使い道 |
|---|---|---|
| W3 末（12/4） | spike の記録、担当2の WP（L3-1a / 1b / 2 / 4 / 5 / 6、W-6）ごとの人日と週ごとの実稼働の見積り、1 PR あたりの所要日数と往復回数の実測 | 調整 C の判定、`release-schedule.md` §6.1（MAIL 遅延時の再判定）の入力 |
| W5 末（12/18） | staging で決済 → Ticket が通るか | M3 の判定。PR-SPEC-MAIL が未マージなら L3-1 の Provider 依存部分の後ろ倒しと再配分 |
| W9 末（1/15） | L3-4 と L1-4 の結合の結果 | L3-6 の範囲の判断 |
| W10 末（1/23） | G1〜G8・G10 の clean pass | 機能フリーズの判定 |

---

### 6. 検証（PR ごと）

`release-runbook.md` §0.3 のコマンドに加えて、領域ごとに次を実行する。実行できない検証は「未実行・理由・公開への影響」を PR に書き、成功として扱わない。CI（Linux）を正とする。

| 領域 | 追加で実行するもの |
|---|---|
| Web | `pnpm --filter @off-r39x/web typecheck`、`pnpm check:boundaries`、`pnpm test:e2e`（直列）、`APP_ENV=development pnpm build:mock`、`pnpm secret-scan --require-build` |
| L3（Worker・照合） | `pnpm test:backend`（実 PG17・実 Redis）、Reliability / Recovery suite、provider double による fault の再現 |
| Infrastructure（L3-7・L3-8） | infra config validation、deployment gate suites、staging への実デプロイと smoke |

- テストの skip / quarantine、retries の追加、仕様違反の実装に合わせた期待値の書換えをしない。
- `gotoHydrated` / `waitForHydration` を使ってから操作を検証する（遷移の完了は React の準備完了を意味しない）。

---

### 7. Open issues

| # | 内容 | 期限・判断者 |
|---|---|---|
| N2-1 | 管理画面の最小構成（O-11）と規模 | W3 末までに見積り、W-6 の WP 計画書で確定 |
| N2-2 | spike の記録の置き場所（Secret・実アドレスなし） | W2 に担当1と合意 |
| N2-3 | 初期データの投入が deploy 手順に入るか | #58（PR-SPEC-SEED）のマージ後に PR-L3-8b で反映 |
| N2-4 | R2 の権限の粒度（O-5） | W10 まで。絞れなければ UCR 候補 |
| N2-5 | PR-SPEC-MAIL が遅れたときの再配分（§6.1） | W3 末の見積りを入力に、運営者が判断 |
| N2-6 | 調整 C の発動 | W3 末のチェックポイント |
| N2-7 | M-3（Data Center）の結論のプライバシーポリシーへの反映 | 運営者（W8 の法務表示） |
| N2-8 | `.claude/agents/*.md` に残る古い記述（ソースが存在しない、など） | agent の起動時に `AGENTS.md` と WP 計画書を優先するよう指定する |
