//! The providers the app has registered, and the field dependencies they declare.

use super::engine::{BatchMode, ProcedureDecl, ProviderDecl, Sink};
use crate::selections::tree::SelectionInput;
use crate::selections::Selector;
use crate::store::engine::{StoreState, WindowLabel};
use crate::types::{AppError, AppResult};
use mma_algebra::Dependents;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// A provider as registered: the procedure it runs, the fields it writes and the fields it reads.
#[derive(Clone, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDef {
    pub id: String,
    /// Name shown while it runs.
    #[serde(default)]
    pub label: Option<String>,
    #[serde(flatten)]
    pub procedure: ProcedureDecl,
    /// Extra-field keys it produces.
    #[serde(default)]
    pub fields: Vec<String>,
    /// Core columns it writes, such as `panoId`.
    #[serde(default)]
    pub provides: Vec<String>,
    /// Fields it reads. Changing one clears what this provider wrote.
    #[serde(default)]
    pub requires: Vec<String>,
    pub batch: BatchMode,
    /// Instances it may run at once, when it cannot run beside itself.
    #[serde(default)]
    pub instances: Option<u32>,
}

/// One item of a run: a registered provider, or a procedure that is not one.
#[derive(Clone, serde::Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RunItem {
    /// A registered provider, with what this run sets on it.
    #[serde(rename_all = "camelCase")]
    Provider {
        id: String,
        /// The extra-field keys to produce, from those the provider declares.
        fields: Vec<String>,
        #[specta(type = Selector<SelectionInput>)]
        select: Selector,
        /// Replaces the registered configuration, as JSON text.
        #[serde(default)]
        config: Option<String>,
        /// Recompute locations that already hold every field it writes.
        #[serde(default)]
        force: bool,
    },
    /// A procedure declared in full by the caller.
    Procedure(ProviderDecl),
}

/// A provider and the windows holding it. It stays registered while any window holds it.
struct Registration {
    def: ProviderDef,
    holders: HashSet<WindowLabel>,
}

#[derive(Default)]
pub struct Providers {
    registrations: HashMap<String, Registration>,
    dependents: Arc<Dependents<String>>,
}

impl Providers {
    /// Hold a provider for `window`, replacing the definition under its id.
    pub fn register(&mut self, window: WindowLabel, def: ProviderDef) {
        let mut holders = self
            .registrations
            .remove(&def.id)
            .map_or_else(HashSet::new, |registration| registration.holders);
        holders.insert(window);
        self.registrations
            .insert(def.id.clone(), Registration { def, holders });
        self.rebuild();
    }

    /// Let go of a provider for `window`, removing it once no window holds it.
    pub fn unregister(&mut self, window: &WindowLabel, id: &str) {
        let Some(registration) = self.registrations.get_mut(id) else {
            return;
        };
        registration.holders.remove(window);
        if registration.holders.is_empty() {
            self.registrations.remove(id);
            self.rebuild();
        }
    }

    /// Let go of every provider `window` holds.
    pub fn release(&mut self, window: &WindowLabel) {
        let held = self.registrations.len();
        self.registrations.retain(|_, registration| {
            registration.holders.remove(window);
            !registration.holders.is_empty()
        });
        if self.registrations.len() != held {
            self.rebuild();
        }
    }

    /// For each field, the fields computed from it.
    pub fn dependents(&self) -> Arc<Dependents<String>> {
        self.dependents.clone()
    }

    /// The declarations a run executes, in order.
    pub fn resolve(&self, items: Vec<RunItem>) -> AppResult<Vec<ProviderDecl>> {
        let mut decls = Vec::with_capacity(items.len());
        for item in items {
            match item {
                RunItem::Procedure(decl) => decls.push(decl),
                RunItem::Provider {
                    id,
                    fields,
                    select,
                    config,
                    force,
                } => {
                    let def = self
                        .registrations
                        .get(&id)
                        .map(|registration| &registration.def)
                        .ok_or_else(|| AppError(format!("no provider '{id}' is registered")))?;
                    let mut procedure = def.procedure.clone();
                    if config.is_some() {
                        procedure.config = config;
                    }
                    decls.push(ProviderDecl {
                        id,
                        label: def.label.clone(),
                        procedure,
                        fields: fields.into_iter().chain(def.provides.clone()).collect(),
                        requires: def.requires.clone(),
                        select,
                        batch: def.batch.clone(),
                        sink: Sink::Patch,
                        force,
                        instances: def.instances,
                    });
                }
            }
        }
        Ok(decls)
    }

    fn rebuild(&mut self) {
        let mut edges: HashMap<String, Vec<String>> = HashMap::new();
        for Registration { def, .. } in self.registrations.values() {
            let outputs = def.fields.iter().chain(&def.provides);
            for input in &def.requires {
                edges
                    .entry(input.clone())
                    .or_default()
                    .extend(outputs.clone().cloned());
            }
        }
        self.dependents = Arc::new(Dependents::new(edges));
    }
}

fn publish(state: &StoreState, change: impl FnOnce(&mut Providers)) -> AppResult<()> {
    let mut mgr = state.lock()?;
    change(&mut mgr.providers);
    let dependents = mgr.providers.dependents();
    for store in mgr.stores.values_mut() {
        store.dependents = dependents.clone();
    }
    Ok(())
}

/// Register a provider, replacing one with the same id.
#[tauri::command]
#[specta::specta]
pub fn provider_register(
    label: WindowLabel,
    state: tauri::State<'_, StoreState>,
    provider: ProviderDef,
) -> AppResult<()> {
    publish(state.inner(), |providers| {
        providers.register(label, provider)
    })
}

/// Remove a registered provider.
#[tauri::command]
#[specta::specta]
pub fn provider_unregister(
    label: WindowLabel,
    state: tauri::State<'_, StoreState>,
    id: String,
) -> AppResult<()> {
    publish(state.inner(), |providers| providers.unregister(&label, &id))
}

/// Let go of every provider a closed window held.
pub(crate) fn release_window(state: &StoreState, window: &WindowLabel) {
    if let Err(e) = publish(state, |providers| providers.release(window)) {
        log::error!("[procedure] releasing providers of window '{window}' failed: {e}");
    }
}

#[cfg(test)]
#[path = "registry.test.rs"]
mod tests;
