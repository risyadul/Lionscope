//! A single explicitly requested exchange. Keep the original header order, repeated
//! fields and any masking or truncation already applied by the negotiated SDK.
use crate::live::{Command, Request};
use serde::Deserialize;
use std::time::{Duration, Instant};

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Body {
    pub content_type: Option<String>,
    pub text: Option<String>,
    pub size: Option<u64>,
    pub truncated: bool,
    pub omitted: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Exchange {
    pub id: u64,
    pub ts: f64,
    pub url: String,
    pub protocol: Option<String>,
    pub request_headers: Vec<(String, String)>,
    pub response_headers: Vec<(String, String)>,
    pub request_body: Option<Body>,
    pub response_body: Option<Body>,
    #[serde(default)]
    pub original_values: bool,
    pub request_complete: Option<bool>,
}

#[derive(Default, Debug)]
pub struct Detail {
    pub exchange: Option<Box<Exchange>>,
    pub unavailable: bool,
    pending: Option<(u64, f64, Instant)>,
}
impl Detail {
    pub fn clear(&mut self) {
        *self = Self::default();
    }
    pub fn waiting(&self) -> bool {
        self.pending.is_some()
    }
    pub fn begin(&mut self, request: &Request) -> Command {
        self.clear();
        self.pending = Some((request.id, request.ts, Instant::now()));
        Command::GetHttpExchange { id: request.id }
    }
    pub fn expire(&mut self) -> bool {
        if self
            .pending
            .is_some_and(|(_, _, t)| t.elapsed() > Duration::from_secs(10))
        {
            self.pending = None;
            self.unavailable = true;
            return true;
        }
        false
    }
    pub fn receive(&mut self, id: u64, value: Option<Box<Exchange>>) {
        let Some((requested, ts, _)) = self.pending else {
            return;
        };
        if requested != id {
            return;
        }
        self.pending = None;
        self.exchange = value.filter(|e| e.id == id && e.ts == ts);
        self.unavailable = self.exchange.is_none();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn request(id: u64) -> Request {
        serde_json::from_value(json!({"id":id,"ts":100.5,"url":"https://example.test","state":"complete","method":"GET"})).unwrap()
    }
    fn response(id: u64) -> Box<Exchange> {
        serde_json::from_value(json!({"id":id,"ts":100.5,"url":"https://example.test","requestHeaders":[],"responseHeaders":[["A","first"],["A","second"]],"responseBody":{"truncated":true,"text":"part"}})).unwrap()
    }
    #[test]
    fn selection_fences_late_and_mismatched_replies() {
        let mut state = Detail::default();
        state.begin(&request(1));
        state.begin(&request(2));
        state.receive(1, Some(response(1)));
        assert!(state.exchange.is_none() && state.waiting());
        state.receive(2, Some(response(2)));
        let data = state.exchange.as_ref().unwrap();
        assert_eq!(data.response_headers.len(), 2);
        assert!(data.response_body.as_ref().unwrap().truncated);
        state.begin(&request(3));
        let mut wrong = response(3);
        wrong.ts += 1.;
        state.receive(3, Some(wrong));
        assert!(state.unavailable && state.exchange.is_none());
        state.begin(&request(4));
        state.clear();
        state.receive(4, Some(response(4)));
        assert!(state.exchange.is_none());
    }
}
