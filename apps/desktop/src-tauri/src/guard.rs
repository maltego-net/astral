//! Чистые проверки на границе JS → Rust (тестируются без окна): адрес оркестратора и allowlist маршрутов.
use std::net::Ipv4Addr;
use url::Url;

/// Адрес оркестратора: https, 127.0.0.1 (dev) или tailnet 100.64.0.0/10 по http. Без пути, query и логина в URL.
pub fn orchestrator_url(raw: &str) -> Result<Url, &'static str> {
    let u = Url::parse(raw.trim()).map_err(|_| "Not a valid URL")?;
    if !u.username().is_empty() || u.password().is_some() || u.query().is_some() || u.fragment().is_some() {
        return Err("Use a plain address like https://host:port");
    }
    if u.path() != "/" && !u.path().is_empty() {
        return Err("Use a plain address like https://host:port");
    }
    let host = u.host_str().ok_or("Not a valid URL")?;
    match u.scheme() {
        "https" => Ok(u),
        "http" => {
            let ip: Option<Ipv4Addr> = host.parse().ok();
            let tailnet = ip.is_some_and(|ip| ip.octets()[0] == 100 && (ip.octets()[1] & 0xC0) == 64);
            if host == "127.0.0.1" || tailnet {
                Ok(u)
            } else {
                Err("Use https, 127.0.0.1 or a Tailscale address (100.64.0.0/10)")
            }
        }
        _ => Err("Use https, 127.0.0.1 or a Tailscale address (100.64.0.0/10)"),
    }
}

/// Что пилюле можно просить у оркестратора; зеркало ISLAND_ROUTES (оркестратор проверяет ещё раз по токену устройства).
const ROUTES: &[(&str, &str)] = &[
    ("GET", "/agents"),
    ("GET", "/approvals"),
    ("GET", "/engines"),
    ("GET", "/machines"),
    ("GET", "/settings"),
    ("GET", "/celebrations"),
    ("GET", "/attachments"),
    ("GET", "/version"),
    ("GET", "/agents/:id/messages"),
    ("POST", "/agents/:id/messages"),
    ("POST", "/todos/quick"),
    ("POST", "/approvals/:id/answer"),
    ("POST", "/attachments/send"),
    ("POST", "/celebrations/:id/shown"),
    ("DELETE", "/attachments/:id"),
];

fn id_ok(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn query_ok(q: &str) -> bool {
    q.split('&').all(|kv| {
        let mut it = kv.splitn(2, '=');
        let (k, v) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
        !k.is_empty() && k.bytes().all(|b| b.is_ascii_lowercase()) && v.len() <= 32 && v.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

/// `GET /approvals?status=pending` → Ok; всё, что не из списка, или с подозрительными символами — Err.
pub fn route_allowed(method: &str, path: &str) -> bool {
    let (p, q) = match path.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path, None),
    };
    if q.is_some_and(|q| !query_ok(q)) || !p.starts_with('/') || p.contains("//") {
        return false;
    }
    let segs: Vec<&str> = p[1..].split('/').collect();
    ROUTES.iter().any(|(m, tpl)| {
        let t: Vec<&str> = tpl[1..].split('/').collect();
        *m == method && t.len() == segs.len() && t.iter().zip(&segs).all(|(t, s)| if *t == ":id" { id_ok(s) } else { t == s })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        for ok in ["https://kit.example.ts.net", "https://kit.example.ts.net:8443/", "http://127.0.0.1:7420", "http://100.101.2.3:7420"] {
            assert!(orchestrator_url(ok).is_ok(), "{ok}");
        }
        for bad in ["http://example.com", "file:///C:/x", "http://192.168.1.2:7420", "http://100.128.0.1", "https://u:p@host", "https://host/api", "https://host?x=1", "ftp://host", "nope"] {
            assert!(orchestrator_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn routes() {
        assert!(route_allowed("GET", "/agents"));
        assert!(route_allowed("GET", "/approvals?status=pending"));
        assert!(route_allowed("POST", "/approvals/a1_B-2/answer"));
        assert!(route_allowed("DELETE", "/attachments/abc"));
        assert!(route_allowed("GET", "/agents/dev/messages?limit=6"));
        assert!(route_allowed("POST", "/todos/quick"));
        for (m, p) in [
            ("POST", "/tasks"),
            ("GET", "/tasks"),
            ("POST", "/approvals/x/decide"),
            ("GET", "/approvals/../tasks"),
            ("POST", "/approvals/..%2Ftasks/answer"),
            ("POST", "/approvals/a/b/answer"),
            ("POST", "/approvals//answer"),
            ("DELETE", "/attachments/ж"),
            ("GET", "/agents?x=1&y=../"),
            ("GET", "/agents#x"),
            ("GET", "agents"),
            ("POST", "/agents"),
        ] {
            assert!(!route_allowed(m, p), "{m} {p}");
        }
        assert!(!route_allowed("DELETE", &format!("/attachments/{}", "a".repeat(65))));
    }
}
