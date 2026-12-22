//! Pkg Guard for OpenIDEA: a thin client of the Node sidecar (`src/server.ts`), like the JetBrains plugin.
//! No engine logic lives here; every Finding comes from the sidecar's reply.

pub mod actions;
pub mod fixes;
pub mod imports;
pub mod install;
pub mod paths;
pub mod present;
pub mod protocol;
pub mod scan;
pub mod settings;
pub mod sidecar;
pub mod store;
pub mod suppressions;
pub mod view;

openidea_plugin::register_plugin!(scan::PkgGuard, providers, views);
