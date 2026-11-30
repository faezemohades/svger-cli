/**
 * Enhanced Plugin Manager
 * Orchestrates plugin execution with hook-based architecture and visual validation
 */

import type {
  EnhancedPlugin,
  PluginHookType,
  PluginHookContext,
  PluginHookResult,
} from '../types/plugin-system.js';
import { logger } from './logger.js';
import { DiagnosticError, ExitCode } from '../contracts/diagnostics.js';
import { compareVisually } from '../utils/visual-diff.js';

/**
 * Plugin execution metrics
 */
interface PluginMetrics {
  pluginName: string;
  hookType: PluginHookType;
  executionTime: number;
  visualDiff?: number;
  validationPassed: boolean;
  error?: string;
}

/**
 * Enhanced Plugin Manager
 * Manages plugin lifecycle, hook execution, and visual validation
 */
export class EnhancedPluginManager {
  private plugins: Map<string, EnhancedPlugin> = new Map();
  private activePlugins: Set<string> = new Set();
  private executionMetrics: PluginMetrics[] = [];
  private readonly MAX_METRICS_SIZE = 1000; // Cap at 1000 entries to prevent memory leak
  private enableVisualValidation = true;

  constructor() {
    logger.debug('EnhancedPluginManager initialized');
  }

  /**
   * Register a plugin
   */
  registerPlugin(
    plugin: EnhancedPlugin,
    options: { activate?: boolean } = {}
  ): void {
    if (this.plugins.has(plugin.name)) {
      const errorMsg = `Plugin "${plugin.name}" is already registered. Cannot register duplicate plugins with the same name.`;
      logger.error(errorMsg);
      throw new Error(errorMsg);
    }

    // Validate plugin structure
    if (!this.validatePlugin(plugin)) {
      const errorMsg = `Plugin "${plugin.name}" failed validation. Cannot register invalid plugin.`;
      logger.error(errorMsg);
      throw new Error(errorMsg);
    }

    // Initialize plugin if it has init method
    if (plugin.init) {
      try {
        plugin.init();
        logger.debug(`Plugin "${plugin.name}" initialized successfully`);
      } catch (error) {
        logger.error(
          `Plugin "${plugin.name}" initialization failed:`,
          (error as Error).message
        );
        return;
      }
    }

    this.plugins.set(plugin.name, plugin);
    if (options.activate !== false) {
      this.activePlugins.add(plugin.name);
    }
    logger.info(
      `✅ Plugin registered: ${plugin.name} v${plugin.version} (${Object.keys(plugin.hooks).length} hooks)`
    );
  }

  /**
   * Activate a registered plugin
   */
  activatePlugin(pluginName: string): void {
    if (!this.plugins.has(pluginName)) {
      throw new Error(`Plugin "${pluginName}" is not registered`);
    }

    this.activePlugins.add(pluginName);
  }

  /**
   * Deactivate a registered plugin
   */
  deactivatePlugin(pluginName: string): void {
    this.activePlugins.delete(pluginName);
  }

  /**
   * Unregister a plugin
   */
  unregisterPlugin(pluginName: string): void {
    const plugin = this.plugins.get(pluginName);
    if (!plugin) {
      logger.warn(`Plugin "${pluginName}" not found`);
      return;
    }

    // Cleanup plugin if it has cleanup method
    if (plugin.cleanup) {
      try {
        plugin.cleanup();
        logger.debug(`Plugin "${pluginName}" cleaned up successfully`);
      } catch (error) {
        logger.warn(
          `Plugin "${pluginName}" cleanup failed:`,
          (error as Error).message
        );
      }
    }

    this.plugins.delete(pluginName);
    logger.info(`🗑️  Plugin unregistered: ${pluginName}`);
  }

  /**
   * Execute plugins for a specific hook
   */
  async executeHook(
    hookType: PluginHookType,
    context: PluginHookContext
  ): Promise<PluginHookContext> {
    const pluginsForHook = this.getPluginsForHook(hookType);

    if (pluginsForHook.length === 0) {
      logger.debug(`No plugins registered for hook: ${hookType}`);
      return context;
    }

    logger.debug(
      `Executing ${pluginsForHook.length} plugin(s) for hook: ${hookType}`
    );

    const currentContext: PluginHookContext = {
      ...context,
      metadata: new Map(context.metadata),
    };
    const startTime = performance.now();

    for (const plugin of pluginsForHook) {
      // Skip if previous plugin requested skip
      if (currentContext.skipRemaining) {
        logger.debug(
          `Skipping remaining plugins for hook: ${hookType} (requested by previous plugin)`
        );
        break;
      }

      try {
        const result = await this.executePluginHook(
          plugin,
          hookType,
          currentContext
        );

        // Update context with plugin result
        if (result.content !== undefined) {
          currentContext.content = result.content;
        }
        if (result.metadata) {
          for (const [key, value] of Object.entries(result.metadata)) {
            currentContext.metadata.set(key, value);
          }
        }
        if (result.skipRemaining) {
          currentContext.skipRemaining = true;
        }
      } catch (error) {
        // Preserve already-classified plugin failures (e.g. validation) so the
        // stable diagnostic code reaches the caller instead of being flattened
        // into a generic hook failure.
        if (error instanceof DiagnosticError) {
          throw error;
        }
        throw new DiagnosticError(
          'E_PLUGIN_HOOK_FAILED',
          `Plugin hook "${hookType}" failed.`,
          {
            exitCode: ExitCode.PluginFailure,
            cause: error,
            metadata: { hook: hookType },
          }
        );
      }
    }

    const totalTime = performance.now() - startTime;
    logger.debug(
      `Hook "${hookType}" execution completed in ${totalTime.toFixed(2)}ms`
    );

    return currentContext;
  }

  /**
   * Execute a single plugin hook with validation
   */
  private async executePluginHook(
    plugin: EnhancedPlugin,
    hookType: PluginHookType,
    context: PluginHookContext
  ): Promise<PluginHookResult> {
    const hookFn = plugin.hooks[hookType];
    if (!hookFn) {
      return { content: context.content };
    }

    const startTime = performance.now();
    const originalContent = context.content;

    logger.debug(`Executing plugin "${plugin.name}" at hook "${hookType}"`);

    // Execute plugin hook
    const result = await hookFn(context);
    const executionTime = performance.now() - startTime;

    // Visual validation if enabled
    let visualDiff = 0;
    let validationPassed = true;

    if (
      this.enableVisualValidation &&
      plugin.validation?.enabled &&
      result.content &&
      result.content !== originalContent
    ) {
      try {
        const compareResult = await compareVisually(
          originalContent,
          result.content,
          plugin.validation.options
        );

        visualDiff = compareResult.mismatchPercent;
      } catch (error) {
        // Directive 04: a validation exception is a mandatory-validation
        // failure, not a warning. It must propagate as an observable, non-zero
        // plugin failure instead of being recorded as `validationPassed=false`
        // while the plugin's transformed output is still accepted.
        const reason = error instanceof Error ? error.message : String(error);
        logger.error(
          `Plugin "${plugin.name}" visual validation failed:`,
          reason
        );
        this.executionMetrics.push({
          pluginName: plugin.name,
          hookType,
          executionTime,
          visualDiff: visualDiff > 0 ? visualDiff : undefined,
          validationPassed: false,
          error: reason,
        });
        throw new DiagnosticError(
          'E_PLUGIN_VALIDATION_FAILED',
          `Plugin "${plugin.name}" visual validation could not be performed at hook "${hookType}": ${reason}`,
          {
            exitCode: ExitCode.PluginFailure,
            cause: error,
            metadata: { plugin: plugin.name, hook: hookType },
          }
        );
      }

      const maxDiff = plugin.validation.maxDiffPercent ?? 5;
      validationPassed = visualDiff <= maxDiff;

      // Directive 04: exceeding the visual diff threshold is a mandatory
      // validation failure. Previously this returned the original content with
      // `skipRemaining: true`, which the caller saw as SUCCESS (a fail-open
      // rejection). It must instead surface as an observable, classified,
      // non-zero plugin failure. Throw OUTSIDE the try above so the engine
      // catch does not re-wrap it and lose its threshold metadata.
      if (!validationPassed) {
        const errorMsg = `Plugin "${plugin.name}" exceeded visual diff threshold: ${visualDiff.toFixed(4)}% > ${maxDiff}%`;
        logger.error(errorMsg);
        this.executionMetrics.push({
          pluginName: plugin.name,
          hookType,
          executionTime,
          visualDiff,
          validationPassed: false,
          error: errorMsg,
        });
        throw new DiagnosticError('E_PLUGIN_VALIDATION_FAILED', errorMsg, {
          exitCode: ExitCode.PluginFailure,
          metadata: {
            plugin: plugin.name,
            hook: hookType,
            visualDiff: Number(visualDiff.toFixed(4)),
            maxDiffPercent: maxDiff,
            reason: 'threshold-exceeded',
          },
        });
      }

      logger.debug(
        `Plugin "${plugin.name}" visual validation passed: ${visualDiff.toFixed(4)}% <= ${maxDiff}%`
      );
    }

    // Record metrics
    this.executionMetrics.push({
      pluginName: plugin.name,
      hookType,
      executionTime,
      visualDiff: visualDiff > 0 ? visualDiff : undefined,
      validationPassed,
    });

    // Implement circular buffer to prevent memory leak in long-running watch mode
    if (this.executionMetrics.length > this.MAX_METRICS_SIZE) {
      this.executionMetrics.shift(); // Remove oldest entry
    }

    logger.debug(
      `Plugin "${plugin.name}" completed in ${executionTime.toFixed(2)}ms` +
        (visualDiff > 0 ? ` (visual diff: ${visualDiff.toFixed(4)}%)` : '')
    );

    return result;
  }

  /**
   * Get plugins that have a specific hook
   */
  private getPluginsForHook(hookType: PluginHookType): EnhancedPlugin[] {
    return Array.from(this.plugins.values()).filter(
      plugin =>
        this.activePlugins.has(plugin.name) &&
        plugin.hooks[hookType] !== undefined
    );
  }

  /**
   * Validate plugin structure
   */
  private validatePlugin(plugin: EnhancedPlugin): boolean {
    // Check required fields
    if (!plugin.name || !plugin.version) {
      logger.error('Plugin must have name and version');
      return false;
    }

    // Check hooks
    if (!plugin.hooks || Object.keys(plugin.hooks).length === 0) {
      logger.error(`Plugin "${plugin.name}" has no hooks defined`);
      return false;
    }

    // Validate hook types
    const validHooks: PluginHookType[] = [
      'before-parse',
      'after-parse',
      'before-stage',
      'after-stage',
      'before-serialize',
      'after-serialize',
    ];

    for (const hookType of Object.keys(plugin.hooks)) {
      if (!validHooks.includes(hookType as PluginHookType)) {
        logger.error(
          `Plugin "${plugin.name}" has invalid hook type: ${hookType}`
        );
        return false;
      }
    }

    // Run custom validation if provided
    if (plugin.validate) {
      let outcome: boolean | { valid: boolean; errors?: string[] };
      try {
        outcome = plugin.validate();
      } catch (error) {
        // Directive 04: exceptions are reported, not silently converted.
        logger.error(
          `Plugin "${plugin.name}" validation threw error:`,
          (error as Error).message
        );
        return false;
      }
      // Support both the boolean and the object result forms. Previously the
      // object form `{ valid, errors }` was always truthy and therefore always
      // accepted even when `valid` was false.
      const valid = typeof outcome === 'boolean' ? outcome : outcome?.valid;
      if (valid !== true) {
        const errors =
          typeof outcome === 'object' && outcome?.errors?.length
            ? `: ${outcome.errors.join('; ')}`
            : '';
        logger.error(
          `Plugin "${plugin.name}" custom validation failed${errors}`
        );
        return false;
      }
    }

    return true;
  }

  /**
   * Get execution metrics
   */
  getMetrics(): PluginMetrics[] {
    return [...this.executionMetrics];
  }

  /**
   * Clear execution metrics
   */
  clearMetrics(): void {
    this.executionMetrics = [];
  }

  /**
   * Get summary of execution metrics
   */
  getMetricsSummary(): {
    totalPlugins: number;
    totalExecutions: number;
    totalExecutionTime: number;
    averageExecutionTime: number;
    validationsPassed: number;
    validationsFailed: number;
  } {
    // Single pass through metrics instead of multiple filters
    let totalExecutionTime = 0;
    let validationsPassed = 0;
    let validationsFailed = 0;

    for (const metric of this.executionMetrics) {
      totalExecutionTime += metric.executionTime;
      if (metric.validationPassed) {
        validationsPassed++;
      } else {
        validationsFailed++;
      }
    }

    const totalExecutions = this.executionMetrics.length;

    return {
      totalPlugins: this.plugins.size,
      totalExecutions,
      totalExecutionTime,
      averageExecutionTime:
        totalExecutions > 0 ? totalExecutionTime / totalExecutions : 0,
      validationsPassed,
      validationsFailed,
    };
  }

  /**
   * List all registered plugins
   */
  listPlugins(): Array<{
    name: string;
    version: string;
    description?: string;
    hooks: PluginHookType[];
  }> {
    return Array.from(this.plugins.values()).map(plugin => ({
      name: plugin.name,
      version: plugin.version,
      description: plugin.description,
      hooks: Object.keys(plugin.hooks) as PluginHookType[],
    }));
  }

  /**
   * Get a specific plugin by name
   */
  getPlugin(name: string): EnhancedPlugin | undefined {
    return this.plugins.get(name);
  }

  /**
   * Check if a plugin is registered
   */
  hasPlugin(name: string): boolean {
    return this.plugins.has(name);
  }

  /**
   * Enable or disable visual validation
   */
  setVisualValidation(enabled: boolean): void {
    this.enableVisualValidation = enabled;
    logger.info(
      `Visual validation ${enabled ? 'enabled' : 'disabled'} for all plugins`
    );
  }

  /**
   * Get total number of registered plugins
   */
  get pluginCount(): number {
    return this.plugins.size;
  }

  /**
   * Get total number of active plugins
   */
  get activePluginCount(): number {
    return this.activePlugins.size;
  }

  /**
   * Clear all plugins (useful for testing)
   */
  clearPlugins(): void {
    // Cleanup all plugins
    for (const plugin of this.plugins.values()) {
      if (plugin.cleanup) {
        try {
          plugin.cleanup();
        } catch (error) {
          logger.warn(
            `Cleanup failed for plugin "${plugin.name}":`,
            (error as Error).message
          );
        }
      }
    }

    this.plugins.clear();
    this.activePlugins.clear();
    this.clearMetrics();
    logger.info('All plugins cleared');
  }
}

// Singleton instance
let pluginManagerInstance: EnhancedPluginManager | null = null;

/**
 * Get the global plugin manager instance
 */
export function getPluginManager(): EnhancedPluginManager {
  if (!pluginManagerInstance) {
    pluginManagerInstance = new EnhancedPluginManager();
  }
  return pluginManagerInstance;
}

/**
 * Reset the plugin manager (useful for testing)
 */
export function resetPluginManager(): void {
  if (pluginManagerInstance) {
    pluginManagerInstance.clearPlugins();
  }
  pluginManagerInstance = null;
}
