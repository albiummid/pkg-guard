//! One spelling of a path for every map key and comparison.
//!
//! The host reports native paths: on Windows `C:\work\app\package.json` in one event and `c:/work/app/package.json`
//! in another. Keys of the store, the "found" sets, owner lookups and the sidecar pool all go through [`key`], so
//! the same file never makes two entries. Calls *to* the host keep the path the host last reported
//! (see `ScanStore::path_of`), never the key.

/// Slashes forward, no trailing slash (but the root `/` stays), a drive letter lower-cased.
pub fn key(path: &str) -> String {
    let mut text = path.replace('\\', "/");
    while text.len() > 1 && text.ends_with('/') && !text.ends_with(":/") {
        text.pop();
    }
    let bytes = text.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        text[..1].make_ascii_lowercase();
    }
    text
}

/// `path` as the host's background document APIs want it: relative to `root`. A path outside the root is returned as is.
pub fn relative(path: &str, root: &str) -> String {
    let (path, root) = (key(path), key(root));
    match path
        .strip_prefix(&root)
        .and_then(|rest| rest.strip_prefix('/'))
    {
        Some(rest) => rest.to_owned(),
        None => path,
    }
}

/// True when `path` is `root` or below it.
pub fn is_within(path: &str, root: &str) -> bool {
    let path = key(path);
    let root = key(root);
    path == root
        || path
            .strip_prefix(root.trim_end_matches('/'))
            .is_some_and(|rest| rest.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_document_path_is_relative_to_its_project_root() {
        assert_eq!(
            relative("/ws/a/packages/api/package.json", "/ws/a/"),
            "packages/api/package.json"
        );
        assert_eq!(
            relative("C:\\ws\\a\\package.json", "c:/ws/a"),
            "package.json"
        );
        assert_eq!(
            relative("/ws/ab/package.json", "/ws/a"),
            "/ws/ab/package.json"
        );
    }

    #[test]
    fn spellings_of_one_path_share_a_key() {
        assert_eq!(
            key("C:\\work\\app\\package.json"),
            "c:/work/app/package.json"
        );
        assert_eq!(key("c:/work/app/package.json"), "c:/work/app/package.json");
        assert_eq!(key("/a/b/"), "/a/b");
        assert_eq!(key("/"), "/");
        assert_eq!(key("C:\\"), "c:/");
    }

    #[test]
    fn within_means_below_or_equal_and_not_a_sibling_prefix() {
        assert!(is_within("/p/package.json", "/p"));
        assert!(is_within("C:\\p\\a\\package.json", "c:/p/"));
        assert!(is_within("/p", "/p"));
        assert!(!is_within("/project2/package.json", "/project"));
    }
}
