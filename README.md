# EarlyMD

EarlyMD は、Windows 11 用のシンプルな Markdown エディタです。フォルダの中の Markdown ファイル（`.md`）を編集します。外部とは通信しません。

ノートを置くフォルダを、EarlyMD では「ノート保管フォルダ」と呼びます。Obsidian の Vault をそのまま開けます。`.obsidian` フォルダは読みも書きもしません。

今の版は 1.0.0 のリリース候補（rc19）です。

## 主な機能

- ライブプレビュー（書いた記法をその場で整形して表示する）
- `[[Wiki リンク]]`、バックリンク、タグ
- ノート保管フォルダ全体の全文検索
- Mermaid の図の表示
- 表のセルの編集
- `.md` ファイルを 1 つずつ開くファイルモード

## 表示の決まりと制限

- プラグイン、テーマ、グラフビューはありません。EarlyMD 自身は同期をしません。
- ノートの中の HTML は描画せず、書いたとおりの文字で表示します。
- 数式（`$...$`）は描画しません。
- 外部の画像（`https://...`）は読み込みません。

すべての項目は [docs/release/README.txt](docs/release/README.txt) の「表示の決まりと制限」にあります。

## 通信しない作り

EarlyMD 自身は外部と通信しません。更新の確認、利用状況の送信、フォントの取得もしません。例外は、ノートの中の http または https のリンクをクリックしたときに、その URL を既定のブラウザに渡すことだけです。

通信しないことは、CSP、ナビゲーションの制御、IPC の許可リストの 3 つで守っています。詳しくは [docs/design.md](docs/design.md) の 1 章と 6 章にあります。

画面の表示に使う WebView2 ランタイム（Windows の部品）は、Microsoft Edge と同じく、自身の更新の確認や診断データの送信をすることがあります。この動きは、Windows と Edge の設定（組織のポリシー）に従います。

## 動作環境

- Windows 11（64 ビット）
- Microsoft Edge WebView2 ランタイム 112.0.1722.45 以上（Windows 11 には標準で入っています）

管理者権限とネットワークは要りません。インストールも要らず、`earlymd.exe` 1 つで動きます。exe にはコード署名をしていません。

使い方、データの置き場所、アンインストールの手順は [docs/release/README.txt](docs/release/README.txt) にあります。配布物の zip には、このファイルの見出しに版を入れたものを同梱します。

## ソースからビルドする

EarlyMD は Tauri 2（Rust）、Svelte 5、TypeScript、CodeMirror 6 で作っています。

ビルドには次のものが要ります。

- Node.js 24 以上
- Rust と Cargo
- Tauri 2 の Windows 向けの前提（[Tauri の Prerequisites](https://v2.tauri.app/start/prerequisites/) を参照）

1. リポジトリ直下で依存をインストールします。

   ```sh
   npm install
   ```

2. 単体の exe をビルドします。

   ```sh
   npm run tauri build
   ```

   `src-tauri/target/release/earlymd.exe` ができます。インストーラーは作りません。

開発用に起動するときは `npm run tauri dev` を使います。

配布物の zip（exe、`LICENSES.txt`、`README.txt`）を作るときは、リポジトリ直下で次の 2 つのコマンドを PowerShell で順に実行します。出力先は `dist-release\` です。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release\build.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release\package.ps1
```

`build.ps1` は、`--remap-path-prefix` で手元のフォルダのパス（利用者のフォルダ、Cargo と rustup の置き場所、リポジトリの場所）を短い名前に置き換えて、`npm run tauri build` を実行します。Rust のコンパイラは、依存のクレートのソースの絶対パスを exe に残すからです。`package.ps1` は、exe に利用者のフォルダのパスが残っていれば止まります。

## テストと Lint

リポジトリ直下で次のコマンドを実行すると、Rust と TypeScript のテスト、Lint、型検査をすべて順に実行します。

```sh
npm run verify
```

1 つでも失敗すると、失敗の終了コードを返します。

## 文書

- [docs/requirements.md](docs/requirements.md)：要求仕様
- [docs/design.md](docs/design.md)：設計書
- [docs/implementation-plan.md](docs/implementation-plan.md)：実装計画（タスクの一覧と完了条件）
- [docs/contracts/ipc.md](docs/contracts/ipc.md)：画面と Rust の間の IPC の契約
- [docs/contracts/frontend.md](docs/contracts/frontend.md)：画面の中の部品の間の契約
- [docs/release/README.txt](docs/release/README.txt)：利用者向けの説明

## 不具合の報告と直し

不具合の報告（issue）と直し（pull request）を受け付けます。送る前に [CONTRIBUTING.md](CONTRIBUTING.md) を読んでください。セキュリティの問題は、公開の issue に書かずに [SECURITY.md](SECURITY.md) の方法で送ってください。

## ライセンス

Copyright (c) 2026 Earlyware Labs

EarlyMD は MIT ライセンスで提供します。全文は [LICENSE](LICENSE) にあります。

EarlyMD が使っているライブラリとそのライセンスの一覧は、`npm run build` が `build/LICENSES.txt` に作ります。アプリでは、画面左上の **[≡]** メニューの **このアプリについて** でも見られます。
