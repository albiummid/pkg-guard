use chrono::Utc;
use serde_json::{json, Value};
use tmp::tempdir;

pub fn total() -> Value {
    json!({ "at": Utc::now().to_string() })
}
