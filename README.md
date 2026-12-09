# 潜水艦人狼（Cloudflare 版）

Cloudflare Workers + Durable Objects で動く、潜水艦人狼のオンライン対戦サーバーとゲーム本体です。

```
public/index.html   ゲーム本体（通信部分は WebSocket 版に差し替え済み）
src/index.js        通信サーバー（Worker + Durable Object。ルーム1つ = DO 1つ）
public/_headers     検索避け・基本のセキュリティヘッダー
wrangler.jsonc      Cloudflare の設定
```

## 1. 手元で動かす

Node.js（LTS）が必要です。

```
npm install
npx wrangler dev
```

`http://localhost:8787` を2つ以上のブラウザ（またはシークレットウィンドウ）で開き、
1つ目で「ルームを作成」、他でルームIDを入れて入室します（開始は3人から）。
スマホから試すときは `npx wrangler dev --ip 0.0.0.0` にして `http://PCのIP:8787` を開きます。

## 2. Cloudflare に公開する

```
npx wrangler login
npx wrangler deploy
```

`https://submarine-werewolf.<あなたのサブドメイン>.workers.dev` で公開されます。
Durable Objects は無料プランでも使えます（SQLite 版・設定済み）。

## 3. 自分の .jp ドメインで公開する

1. Cloudflare ダッシュボードで「サイトを追加」→ ドメイン名を入力 → Free プランを選ぶ。
2. 表示された2つのネームサーバーを、XServerドメイン側のネームサーバー設定に登録する。
3. Cloudflare 上でドメインが「有効（Active）」になるまで待つ（数時間〜1日ほど）。
4. `wrangler.jsonc` 末尾の3行のコメントを外し、`game.example.jp` を実際のホスト名に書き換える。
5. もう一度 `npx wrangler deploy`。

## 4. 限定公開にする

### A. Cloudflare Access（メール認証・おすすめ）

サイト全体（WebSocket を含む）に、許可したメールアドレスの人だけが入れる入口を付けます。無料プランは50ユーザーまで。

1. ダッシュボード左の **Zero Trust** を開き、初回はチーム名を決めて **Free** プランを選ぶ。
2. **Settings → Authentication** で「One-time PIN」が有効なことを確認（初期状態で有効。メールに届く確認コードでログインします）。
3. **Access → Applications → Add an application → Self-hosted**。
4. **Application domain** に公開しているホスト名（例: `game.example.jp`）を入れる。
5. ポリシーを作る: Action = **Allow**、Include = **Emails** に、入れたい人のメールアドレスを並べる。
6. 保存。以後、そのホスト名を開くとメールの確認コードを求められます。

重要: `workers.dev` の URL が生きたままだと、そちらからは Access を通らず入れてしまいます。
`wrangler.jsonc` で `workers_dev` と `preview_urls` を `false` にして（手順3の4）、再デプロイしてください。

### B. 合言葉（メール不要・手軽）

```
npx wrangler secret put PASSPHRASE
```

合言葉を入力して保存すると、ルームに入るとき合言葉を聞かれるようになります（正しく入れた端末は記憶されます）。
ページのHTML自体は誰でも見えますが、対戦サーバーには合言葉なしでは入れません。
変更は同じコマンドで上書き、解除は `npx wrangler secret delete PASSPHRASE` です。

### A と B の併用

Access で入れる人を絞り、さらに合言葉を付ける使い方もできます。

どちらの方法でも、ページには `noindex`（検索に出さない指定）が入っています。

## 5. 無料枠の目安

Durable Objects の無料枠は、リクエスト 100,000回/日、実行時間 13,000 GB秒/日です（UTC 0時 = 日本時間9時にリセット）。
WebSocket の受信メッセージは20通で1リクエスト換算、送信は無料です。
10人が動き続ける最悪ケースで、1日あたり約4時間ぶんのプレイが目安です（概算）。
上限を超えるとその日は新しい通信が失敗します。心配なら Workers Paid プランにしてください。

## 6. 仕組みのメモ

- 切断しても3秒以内に再接続できれば、同じプレイヤーとして復帰します（位置・名前・ホスト権限を保持）。
- 3秒を超えて切れた場合は、ルームから退出した扱いになり、ゲーム側は入室画面に戻ります。
- ホスト（`h:1`）は同時に1人だけ。サーバーが重複を拒否します。
- 1ルーム最大24接続、1通16KBまで、1秒150通までに制限しています。
- 同じホスト名以外のページからの WebSocket 接続は拒否します。

## 7. 公開前の確認

衣装コードの一部は、既存作品のキャラクターを連想させるデザインです。
身内で遊ぶ分には問題になりにくいですが、広く公開する場合は外すか、オリジナルに差し替えてください。
