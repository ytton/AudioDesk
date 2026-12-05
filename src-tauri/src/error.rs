use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub category: String,
    pub code: String,
    pub message: String,
    pub operation: String,
    pub details: Option<String>,
}

impl CommandError {
    pub fn operational(code: &str, message: impl Into<String>, operation: &str) -> Self {
        Self {
            category: "operational".into(),
            code: code.into(),
            message: message.into(),
            operation: operation.into(),
            details: None,
        }
    }

    pub fn fault(code: &str, message: impl Into<String>, operation: &str) -> Self {
        Self {
            category: "fault".into(),
            code: code.into(),
            message: message.into(),
            operation: operation.into(),
            details: None,
        }
    }

    pub fn cancelled(operation: &str) -> Self {
        Self {
            category: "cancelled".into(),
            code: "cancelled".into(),
            message: "操作已取消".into(),
            operation: operation.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: impl Into<String>) -> Self {
        self.details = Some(details.into());
        self
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for CommandError {}

pub type CmdResult<T> = Result<T, CommandError>;
