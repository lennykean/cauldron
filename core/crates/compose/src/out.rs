//! What gets written as YAML or JSON.

use crate::go::Date;
use crate::value::Value;

/// Like [`Value`], but without places, and the entries of some maps have an order.
#[derive(Clone, Debug, PartialEq)]
pub enum Out {
    Null,
    Bool(bool),
    Int(i64),
    Big(u64),
    Float(f64),
    Date(Date),
    Text(String),
    List(Vec<Out>),
    /// In this order.
    Fields(Vec<(String, Out)>),
    /// Sorted by their names. YAML and JSON do that differently.
    Map(Vec<(String, Out)>),
}

impl Out {
    pub fn list<T: Into<Out>>(items: impl IntoIterator<Item = T>) -> Out {
        Out::List(items.into_iter().map(Into::into).collect())
    }

    pub fn map<K: Into<String>, V: Into<Out>>(entries: impl IntoIterator<Item = (K, V)>) -> Out {
        Out::Map(entries.into_iter().map(|(key, value)| (key.into(), value.into())).collect())
    }
}

impl From<&Value> for Out {
    fn from(value: &Value) -> Out {
        match value {
            Value::Null => Out::Null,
            Value::Bool(value) => Out::Bool(*value),
            Value::Int(value) => Out::Int(*value),
            Value::Big(value) => Out::Big(*value),
            Value::Float(value) => Out::Float(*value),
            Value::Date(value) => Out::Date(value.clone()),
            Value::Text(value) => Out::Text(value.clone()),
            Value::List(list) => Out::list(list.iter().map(|node| &node.value)),
            Value::Map(map) => Out::map(map.iter().map(|(key, node)| (key, &node.value))),
        }
    }
}

impl From<&str> for Out {
    fn from(text: &str) -> Out {
        Out::Text(text.into())
    }
}

impl From<String> for Out {
    fn from(text: String) -> Out {
        Out::Text(text)
    }
}

impl From<&String> for Out {
    fn from(text: &String) -> Out {
        Out::Text(text.clone())
    }
}

impl From<bool> for Out {
    fn from(value: bool) -> Out {
        Out::Bool(value)
    }
}

impl From<i64> for Out {
    fn from(value: i64) -> Out {
        Out::Int(value)
    }
}

impl From<f64> for Out {
    fn from(value: f64) -> Out {
        Out::Float(value)
    }
}
