use super::*;
use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
    routing::{delete, get, post},
};
use cgear_contracts::{AuthScope, KeyringSecretRequest};

// Mount only on the decrypted inner router, never on the direct HTTP router.
pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/secrets/providers", get(list))
        .route("/api/secrets/providers/{id}/probe", post(probe))
        .route("/api/secrets/keyring", post(store))
        .route("/api/secrets/keyring/{key}", delete(remove))
        .with_state(state)
}

impl From<SecretError> for ApiError {
    fn from(error: SecretError) -> Self {
        match error {
            SecretError::InvalidReference => Self::bad_request("Invalid secret reference or key."),
            SecretError::InvalidValue => Self::bad_request("Invalid or oversized secret."),
            SecretError::ReadOnly => Self::bad_request("Read-only secret provider."),
            SecretError::Unavailable => Self::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "secret_provider_unavailable",
                "Secret provider unavailable or item missing.",
                true,
            ),
        }
    }
}

async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Vec<SecretProviderInfo>> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessRead)?;
    Ok(Json(state.secret_providers.list().await))
}

async fn probe(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<SecretProviderInfo> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    Ok(Json(state.secret_providers.probe(&id).await.map_err(
        |_| ApiError::not_found("Unknown secret provider."),
    )?))
}

async fn store(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: std::result::Result<Json<KeyringSecretRequest>, JsonRejection>,
) -> std::result::Result<StatusCode, ApiError> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    let Json(request) = payload.map_err(|_| ApiError::bad_request("Invalid keyring request."))?;
    let secret = Zeroizing::new(request.secret);
    state
        .secret_providers
        .get("keyring")?
        .put(&request.key, &secret)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> std::result::Result<StatusCode, ApiError> {
    authenticate_with_scope(&state, &headers, AuthScope::AccessWrite)?;
    state.secret_providers.get("keyring")?.delete(&key).await?;
    Ok(StatusCode::NO_CONTENT)
}
