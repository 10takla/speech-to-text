use base64::Engine;

#[derive(serde::Serialize)]
pub struct SupertonicResponse { status: u16, data: String }

fn endpoint(base_url: &str, route: &str, body: &str) -> Result<reqwest::Url, String> {
    let post = route == "v1/tts";
    if !matches!(route, "v1/health" | "v1/styles" | "v1/tts") || post != !body.is_empty() {
        return Err("Некорректный запрос Supertonic.".into());
    }
    let url = reqwest::Url::parse(base_url).map_err(|_| "Некорректный адрес Supertonic.")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() || !url.username().is_empty()
        || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err("Адрес Supertonic должен быть HTTP(S), без пароля и параметров.".into());
    }
    reqwest::Url::parse(&format!("{}/{route}", base_url.trim_end_matches('/'))).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn supertonic_http(base_url: String, route: String, body: String) -> Result<SupertonicResponse, String> {
    let url = endpoint(&base_url, &route, &body)?;
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(120))
        .build().map_err(|error| error.to_string())?;
    let request = if body.is_empty() { client.get(url) }
        else { client.post(url).header("Content-Type", "application/json").body(body) };
    let response = request.send().await.map_err(|error| format!("Supertonic недоступен: {error}"))?;
    let status = response.status().as_u16();
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    Ok(SupertonicResponse { status, data: base64::engine::general_purpose::STANDARD.encode(bytes) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_supertonic_routes_and_methods_are_allowed() {
        assert_eq!(endpoint("http://127.0.0.1:7788/", "v1/styles", "").unwrap().as_str(), "http://127.0.0.1:7788/v1/styles");
        assert_eq!(endpoint("http://127.0.0.1:7788", "v1/tts", "{\"text\":\"hi\"}").unwrap().as_str(), "http://127.0.0.1:7788/v1/tts");
        assert!(endpoint("file:///etc", "v1/styles", "").is_err());
        assert!(endpoint("http://localhost:7788?x=1", "v1/styles", "").is_err());
        assert!(endpoint("http://localhost:7788", "../admin", "").is_err());
        assert!(endpoint("http://localhost:7788", "v1/tts", "").is_err());
        assert!(endpoint("http://localhost:7788", "v1/styles", "{}").is_err());
    }
}
