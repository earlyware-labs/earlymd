//! ハンドルで実体を確かめる処理（C4。設計書 6.2）
//!
//! - 開く対象・自分が作った一時ファイルを、**削除（名前変更）を共有しない**ハンドルで開いて持つ。持っている間は、
//!   そのファイルの削除・名前変更に加えて、親フォルダ（祖先）の名前変更もできない（NTFS は、中に開いている
//!   ファイルがあるフォルダの名前変更を拒否する）。
//! - [`final_path`]：ハンドルが指す実体のパス（`GetFinalPathNameByHandleW`。`\\?\C:\...` の形で、リンク・短い名前を
//!   解決したもの）。パスの文字列ではなく、開いたファイルそのものの場所を確かめるのに使う。
//! - [`same_file`]：2 つのハンドルが同じファイルか（ボリュームの番号とファイル ID）。
//! - [`rename_no_replace`]・[`delete_on_close`]：ハンドルで指したファイルの名前を変える（上書きしない）・消す。
//!   動かす・消すファイルをパスで指さないので、ほかのファイルを動かしたり消したりしない。
//! - [`shell_path`]：Shell に渡す形（`\\?\` の無い形）に変えても意味が変わらないパスか確かめて変える。

use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf, Prefix};

use crate::fs_ops::shell::plain_path;
use crate::vault::check_relative;

/// 名前が、`\\?\` の無い形（Win32 の通常のパス）でも同じ意味になる 1 つの名前か。
/// 末尾の `.`・空白、予約名、禁止文字などは、通常のパスでは別の名前に読み替えられる（A1 の名前の規則と同じ）
fn is_plain_safe_name(name: &str) -> bool {
    matches!(check_relative(name).as_deref(), Ok([one]) if one == name)
}

/// 実体のパス（`\\?\C:\...`・`\\?\UNC\...`）を、Shell に渡す形（`C:\...`・`\\server\share\...`）に変える。
/// 変えると意味が変わる要素（末尾の `.`・空白、予約名など。Vault のルートとその祖先も含む）があれば None。
/// ドライブ文字・UNC 以外（`\\?\Volume{...}` など）も None
pub(crate) fn shell_path(real: &Path) -> Option<PathBuf> {
    let plain = plain_path(real);
    let mut components = plain.components();
    match components.next()? {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(_) | Prefix::UNC(_, _) => {}
            _ => return None,
        },
        _ => return None,
    }
    if components.next()? != Component::RootDir {
        return None;
    }
    let mut any = false;
    for component in components {
        match component {
            Component::Normal(name) if name.to_str().is_some_and(is_plain_safe_name) => any = true,
            _ => return None,
        }
    }
    any.then_some(plain)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, FileRenameInfo, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
        SetFileInformationByHandle, DELETE, FILE_GENERIC_WRITE, FILE_ID_INFO, FILE_NAME_NORMALIZED,
        FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_RENAME_INFO, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, VOLUME_NAME_DOS,
    };

    /// 既存のファイルを読み取りで開く。削除・名前変更は共有しない（持つ間、対象と祖先を動かせない）。
    /// 共有の判定が効くよう、属性だけでなく内容の読み取りの権限で開く
    pub(crate) fn open_pinned(path: &Path) -> io::Result<File> {
        fs::OpenOptions::new()
            .access_mode(FILE_READ_DATA | FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(path)
    }

    /// 通常のパス（Win32 の解釈）で開き直す（[`same_file`] で比べるため。属性の読み取りだけ）
    pub(crate) fn open_for_identity(path: &Path) -> io::Result<File> {
        fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(path)
    }

    /// 一時ファイルを `CREATE_NEW` で作る（既にあれば `AlreadyExists` で、何も触らない）。
    /// 書き込み・削除の権限つきで、読み取りだけを共有する（ほかのプロセスに書き換え・名前変更・削除させない）
    pub(crate) fn create_pinned(path: &Path) -> io::Result<File> {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .access_mode(FILE_GENERIC_WRITE | DELETE | FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ)
            .open(path)
    }

    /// ハンドルが指す実体のパス（`\\?\` 付き。正規化した長い名前）
    pub(crate) fn final_path(file: &File) -> io::Result<PathBuf> {
        let mut buf = vec![0u16; 512];
        loop {
            let capacity = u32::try_from(buf.len()).map_err(io::Error::other)?;
            // SAFETY: ハンドルは file が持つ有効なもので、buf は capacity 個の u16 を書ける
            let len = unsafe {
                GetFinalPathNameByHandleW(
                    file.as_raw_handle(),
                    buf.as_mut_ptr(),
                    capacity,
                    FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
                )
            } as usize;
            if len == 0 {
                return Err(io::Error::last_os_error());
            }
            if len < buf.len() {
                buf.truncate(len);
                return Ok(PathBuf::from(std::ffi::OsString::from_wide(&buf)));
            }
            // 足りない：len は終端の NUL を含む必要な長さ
            buf.resize(len + 1, 0);
        }
    }

    fn file_id(file: &File) -> io::Result<(u64, [u8; 16])> {
        let mut info = FILE_ID_INFO::default();
        // SAFETY: ハンドルは有効で、info は FILE_ID_INFO の大きさを書ける
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileIdInfo,
                std::ptr::from_mut(&mut info).cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((info.VolumeSerialNumber, info.FileId.Identifier))
    }

    /// 2 つのハンドルが同じファイルを指すか
    pub(crate) fn same_file(a: &File, b: &File) -> io::Result<bool> {
        Ok(file_id(a)? == file_id(b)?)
    }

    /// ハンドルのファイルを `target`（実体の絶対パス）へ名前変更する（上書きしない。同名があれば `AlreadyExists`）。
    /// `SetFileInformationByHandle` の `FileRenameInfo` を使い、動かすファイルはパスでなくハンドルで指す。
    /// 名前だけを渡すと今の作業フォルダからの相対として扱われ、基準のフォルダのハンドル（`RootDirectory`）は
    /// 受け付けられない（エラー 87）ので、移す先は絶対パスで渡す。呼び出し側は、一時ファイルと同じフォルダ
    /// （一時ファイルを開いている間は、それと祖先の名前を変えられない）を渡し、変えた後の実体を確かめる
    pub(crate) fn rename_no_replace(file: &File, target: &Path) -> io::Result<()> {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = target.as_os_str().encode_wide().collect();
        let name_bytes = wide.len() * 2;
        let header = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
        let total = (header + name_bytes + 2).max(std::mem::size_of::<FILE_RENAME_INFO>());
        // FILE_RENAME_INFO の配置に合うよう u64 で確保する
        let mut buf = vec![0u64; total.div_ceil(8)];
        let info = buf.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        // SAFETY: buf は FILE_RENAME_INFO と名前を収める大きさで、配置も合っている。書くのは確保した範囲の中だけ
        unsafe {
            (*info).Anonymous.ReplaceIfExists = false;
            (*info).RootDirectory = std::ptr::null_mut();
            (*info).FileNameLength = u32::try_from(name_bytes).map_err(io::Error::other)?;
            std::ptr::copy_nonoverlapping(
                wide.as_ptr(),
                std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
                wide.len(),
            );
        }
        let size = u32::try_from(buf.len() * 8).map_err(io::Error::other)?;
        // SAFETY: ハンドルは DELETE の権限つきで有効。info は size バイトの有効な領域
        let ok = unsafe {
            SetFileInformationByHandle(file.as_raw_handle(), FileRenameInfo, info.cast(), size)
        };
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    pub(crate) use crate::fs_ops::delete_on_close;
}

/// Windows 以外（開発時のコンパイル用。ハンドルでの確認はできないので失敗にする）
#[cfg(not(windows))]
mod platform {
    use super::*;

    fn unsupported<T>() -> io::Result<T> {
        Err(io::Error::other("Windows 以外には対応していない"))
    }
    pub(crate) fn open_pinned(_path: &Path) -> io::Result<File> {
        unsupported()
    }
    pub(crate) fn open_for_identity(_path: &Path) -> io::Result<File> {
        unsupported()
    }
    pub(crate) fn create_pinned(_path: &Path) -> io::Result<File> {
        unsupported()
    }
    pub(crate) fn final_path(_file: &File) -> io::Result<PathBuf> {
        unsupported()
    }
    pub(crate) fn same_file(_a: &File, _b: &File) -> io::Result<bool> {
        unsupported()
    }
    pub(crate) fn rename_no_replace(_file: &File, _target: &Path) -> io::Result<()> {
        unsupported()
    }
    pub(crate) fn delete_on_close(_file: &File) -> io::Result<()> {
        unsupported()
    }
}

pub(crate) use platform::{
    create_pinned, delete_on_close, final_path, open_for_identity, open_pinned, rename_no_replace,
    same_file,
};
