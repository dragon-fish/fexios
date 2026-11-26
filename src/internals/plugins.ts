import type { FexiosHookStore, FexiosPlugin } from '../types.js'

const HOOK_PLUGIN_SYMBOL = Symbol('FEXIOS_HOOK_PLUGIN')

type TaggedHookStore = FexiosHookStore & { [HOOK_PLUGIN_SYMBOL]?: string }

/**
 * Tag a hook store entry with the name of the plugin that registered it.
 */
export function setHookPlugin(
  entry: FexiosHookStore,
  pluginName: string
): void {
  ;(entry as TaggedHookStore)[HOOK_PLUGIN_SYMBOL] = pluginName
}

/**
 * Read the plugin name associated with a hook store entry, if any.
 */
export function getHookPlugin(entry: FexiosHookStore): string | undefined {
  return (entry as TaggedHookStore)[HOOK_PLUGIN_SYMBOL]
}

/**
 * Merge a parent instance's hooks with freshly reinstalled plugin hooks on an
 * extended child instance, preserving the parent's relative hook execution order.
 *
 * - Non-plugin hooks are cloned directly from the parent.
 * - Plugin hooks from the parent are replaced in-place by the child's newly
 *   installed hooks for the same (plugin, event) pair so closures bind to the
 *   child instance without duplicating or leaking parent plugin state.
 * - Any newly installed child plugin hooks without a matching parent slot are
 *   appended in their installation order.
 */
export function mergeExtendedHooks(
  parentHooks: FexiosHookStore[],
  childPluginHooks: FexiosHookStore[],
  installedPlugins: Map<string, FexiosPlugin>
): FexiosHookStore[] {
  const queues = new Map<string, FexiosHookStore[]>()
  const consumed = new Set<FexiosHookStore>()

  for (const entry of childPluginHooks) {
    const pluginName = getHookPlugin(entry)
    if (!pluginName) continue
    const key = `${pluginName}\0${String(entry.event)}`
    let queue = queues.get(key)
    if (!queue) {
      queue = []
      queues.set(key, queue)
    }
    queue.push(entry)
  }

  const merged: FexiosHookStore[] = []
  for (const entry of parentHooks) {
    const pluginName = getHookPlugin(entry)
    if (!pluginName) {
      merged.push({ event: entry.event, action: entry.action })
      continue
    }
    if (!installedPlugins.has(pluginName)) {
      continue
    }
    const key = `${pluginName}\0${String(entry.event)}`
    const replacement = queues.get(key)?.shift()
    if (replacement) {
      consumed.add(replacement)
      merged.push(replacement)
    }
  }

  for (const entry of childPluginHooks) {
    if (!consumed.has(entry)) {
      merged.push(entry)
    }
  }

  return merged
}
