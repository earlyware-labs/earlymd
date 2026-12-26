//! コマンドとイベントで共通に使う型（設計書 7 章・8 章）

use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

/// Vault の最上位からの相対パス。区切りは `/`、先頭に `/` を付けない（例：`仕事/会議.md`）。
/// 文字列は表示用の綴り（ファイルシステム上の大文字・小文字のまま）。
/// 比較・ハッシュ・順序は大文字・小文字を区別しない（Windows のファイルシステムに合わせる。設計書 11.3）。
/// 規則は「1 文字ずつ Unicode の小文字にしたもの（`char::to_lowercase`。前後の文字によらない）」を
/// キーにして比べる。画面側の `vaultPathKey`（src/lib/ipc/path.ts）と同じ規則。
/// Rust 側は受け取るたびに共通のパス検証（設計書 6.2）を通す。
// 1 要素の構造体なので、serde は中の文字列としてそのまま読み書きする
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
pub struct VaultPath(pub String);

impl VaultPath {
    /// 比較用のキーの文字の並び（1 文字ずつ小文字にする）
    fn key_chars(&self) -> impl Iterator<Item = char> + '_ {
        self.0.chars().flat_map(char::to_lowercase)
    }

    /// 比較用のキー（大文字・小文字を揃えたもの）
    pub fn key(&self) -> String {
        self.key_chars().collect()
    }
}

impl PartialEq for VaultPath {
    fn eq(&self, other: &Self) -> bool {
        self.key_chars().eq(other.key_chars())
    }
}

impl Eq for VaultPath {}

impl std::hash::Hash for VaultPath {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        for c in self.key_chars() {
            c.hash(state);
        }
        // 区切り（str の Hash と同じく、続く値と混ざらないようにする）
        0xffu8.hash(state);
    }
}

impl PartialOrd for VaultPath {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for VaultPath {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.key_chars().cmp(other.key_chars())
    }
}

/// ファイルの指紋（設計書 8.1 の 4）。画面側は中身を解釈せず、受け取ったものをそのまま返す。
/// 比べるときは 3 つの値すべてが一致したら同じとみなす。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Fingerprint {
    /// 更新日時（Windows の FILETIME、100 ナノ秒単位を 10 進の文字列にしたもの）。
    /// JavaScript の数値では桁が足りないため文字列で持つ
    pub modified: String,
    /// 大きさ（バイト）
    #[cfg_attr(test, ts(type = "number"))]
    pub size: u64,
    /// 内容の SHA-256（小文字の 16 進 64 文字）
    pub sha256: String,
}

/// ファイル一覧の項目の種類
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    /// フォルダ
    Folder,
    /// ノート（拡張子 `.md`）
    Note,
    /// ノート以外のファイル（画像・添付など）
    File,
}

/// ファイル一覧の 1 項目。走査・監視から除外するもの（設計書 13 章の補足）は含まない
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: VaultPath,
    pub kind: EntryKind,
    /// 更新日時（FILETIME の 10 進の文字列。指紋の `modified` と同じ表し方）。分からない・0 なら null。
    /// フォルダはいつも null（IPC 契約 1.7。設計書 12.5）
    pub modified: Option<String>,
    /// 作成日時（同じ表し方）。分からない・0 なら null。フォルダはいつも null
    pub created: Option<String>,
}

impl FileEntry {
    /// 日時の無い項目（フォルダ、または日時が分からないファイル）
    pub fn untimed(path: VaultPath, kind: EntryKind) -> Self {
        FileEntry {
            path,
            kind,
            modified: None,
            created: None,
        }
    }
}

/// 日時（FILETIME、100 ナノ秒単位）を IPC の表し方（10 進の文字列）にする。0 は「分からない」として null
pub fn filetime_text(value: u64) -> Option<String> {
    (value != 0).then(|| value.to_string())
}

/// 開いている Vault の情報
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    /// Vault のフォルダの絶対パス（表示と設定の保存に使う）
    pub root: String,
    /// 表示名（フォルダ名）
    pub name: String,
    /// Vault を開くたびに増える番号（アプリを起動している間だけ有効。1 から）。
    /// `vault-changed`・`vault-rescan` にも同じ番号を付ける。画面は自分が開いた Vault の番号と一致する
    /// イベントだけを当てはめ、違うもの（前の Vault のもの）は捨てる
    #[cfg_attr(test, ts(type = "number"))]
    pub session: u64,
}

/// 異常終了などで残った一時ファイル・バックアップの種類（設計書 8.3）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum LeftoverKind {
    /// `.<ファイル名>.<乱数>.tmp`：書き込み途中の一時ファイル
    Tmp,
    /// `.<ファイル名>.<乱数>.bak.tmp`（1.6。前の版の `.<ファイル名>.<乱数>.bak` も）：置き換え前の元のファイル
    Bak,
}

/// 残っていた一時ファイル・バックアップ。Rust は削除せず、知らせるだけにする（設計書 8.3）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LeftoverFile {
    /// 残っていたファイル自体のパス
    pub path: VaultPath,
    pub kind: LeftoverKind,
    /// ファイル名から推定した元のノートのパス（推定できなければ null）
    pub original: Option<VaultPath>,
}

/// Vault を開いたときに、残ったバックアップから元の名前に戻したノート（設計書 8.3「置き換えの途中で強制終了した
/// 場合の復旧」。F1）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RestoredNote {
    /// 元に戻したノートのパス
    pub path: VaultPath,
    /// 元の名前に戻したバックアップ（戻す前のパス。もう無い）
    pub backup: VaultPath,
}

/// 改行コードごとの個数（設計書 8.1 の 3。ステータスバーの表示と、新しい改行の決定に使う）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct EolCounts {
    pub crlf: u32,
    pub lf: u32,
    /// 単独の CR。1 以上なら読み取り専用（`ReadOnlyReason::LoneCr`）
    pub lone_cr: u32,
}

/// 読み取り専用で開く理由（設計書 8.1 の 2、S3 の 2.3）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum ReadOnlyReason {
    /// UTF-8 として解釈できない。`text` は不正なバイトを U+FFFD に置き換えた表示用の文字列
    InvalidUtf8,
    /// 単独の CR（古い Mac 形式の改行）を含む。編集箇所以外を保ったまま保存できない場合がある
    LoneCr,
}

/// 未保存の本文（検索・リンク更新に渡す。設計書 11.5）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UnsavedNote {
    pub path: VaultPath,
    /// エディタの現在の本文（CodeMirror の文書。改行は LF に揃っていてよい。BOM は含めない）
    pub text: String,
}

/// タブで開いているノート（名前変更時の分担に使う。設計書 11.4 の 4）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct OpenNote {
    pub path: VaultPath,
    /// 未保存の内容があればエディタの現在の本文、なければ null（このとき Rust は索引の内容を使う）
    pub unsaved_text: Option<String>,
}

/// ノートの中の 1 か所（リンク・一致した行など）。
/// 文字位置は使わず、行番号とその行の文字列で表す（設計書 7 章「位置の表し方」）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LineRef {
    /// 1 始まりの行番号。改行は CRLF・LF・単独 CR をどれも 1 つと数える（CodeMirror と同じ）
    pub line: u32,
    /// その行の文字列（改行を含まない）
    pub line_text: String,
}

/// リンクの種類（解決規則が違う。設計書 11.3）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum LinkKind {
    /// `[[...]]` と `![[...]]`。`/` を含めば Vault の最上位から、含まなければファイル名で探す
    Wiki,
    /// `[text](path)` と `![](path)`（参照形式を含む）。リンク元のフォルダからの相対パス
    Markdown,
}

#[cfg(test)]
mod tests {
    use super::VaultPath;
    use std::collections::{BTreeSet, HashSet};

    fn p(s: &str) -> VaultPath {
        VaultPath(s.into())
    }

    /// 比較・ハッシュ・順序が、どれも大文字・小文字を区別しない同じ規則になっている
    #[test]
    fn vault_path_ignores_case_consistently() {
        assert_eq!(p("仕事/Readme.MD"), p("仕事/readme.md"));
        assert_ne!(p("a.md"), p("b.md"));
        assert_eq!(p("ÄÖ/Σ.md"), p("äö/σ.md"));

        let hashed: HashSet<VaultPath> = [p("A.md"), p("a.md"), p("B.md")].into_iter().collect();
        assert_eq!(hashed.len(), 2);
        assert!(hashed.contains(&p("b.MD")));

        let ordered: BTreeSet<VaultPath> = [p("b.md"), p("A.md"), p("a.md"), p("C.md")]
            .into_iter()
            .collect();
        let keys: Vec<String> = ordered.iter().map(VaultPath::key).collect();
        assert_eq!(keys, ["a.md", "b.md", "c.md"]);
        // 順序と等しさが一致する（Ord の約束）
        assert_eq!(p("X.md").cmp(&p("x.md")), std::cmp::Ordering::Equal);
        assert!(p("a.md") < p("B.md"));
        // 表示用の綴りは保つ
        assert_eq!(p("Readme.MD").0, "Readme.MD");
    }
}
