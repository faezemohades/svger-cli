import path from 'path';
import type { FrameworkType } from '../types/index.js';

export type ComponentExportStyle = 'default' | 'named';

export interface FrameworkArtifactContract {
  readonly extension: (typescript: boolean) => string;
  readonly componentExportStyle: ComponentExportStyle;
  readonly exportedName: (componentName: string) => string;
  readonly moduleSpecifier: (componentName: string) => string;
  readonly barrel: boolean;
}

export interface BarrelExportPlan {
  readonly componentName: string;
  readonly exportStyle?: ComponentExportStyle;
  readonly exportedName?: string;
  readonly moduleSpecifier?: string;
}

export interface BarrelContentOptions {
  /**
   * Whether to emit the standard "SVG Components Index" banner. When false a
   * short, generic banner is used instead (e.g. when merging into a file that
   * is not exclusively owned by svger-cli).
   */
  readonly generatedHeader?: boolean;
  /**
   * Pre-existing export entries to preserve verbatim. They are re-emitted
   * before generated exports and are never deduplicated against generated
   * ones, so unrelated content in a user-owned barrel is left untouched.
   */
  readonly preservedExports?: readonly string[];
}

const CONTRACTS: Readonly<Record<FrameworkType, FrameworkArtifactContract>> =
  Object.freeze({
    react: {
      extension: typescript => (typescript ? 'tsx' : 'jsx'),
      componentExportStyle: 'default',
      exportedName: componentName => componentName,
      moduleSpecifier: componentName => `./${componentName}`,
      barrel: true,
    },
    'react-native': {
      extension: typescript => (typescript ? 'tsx' : 'jsx'),
      componentExportStyle: 'default',
      exportedName: componentName => componentName,
      moduleSpecifier: componentName => `./${componentName}`,
      barrel: true,
    },
    vue: {
      extension: () => 'vue',
      componentExportStyle: 'default',
      exportedName: componentName => componentName,
      moduleSpecifier: componentName => `./${componentName}.vue`,
      barrel: true,
    },
    svelte: {
      extension: () => 'svelte',
      componentExportStyle: 'default',
      exportedName: componentName => componentName,
      moduleSpecifier: componentName => `./${componentName}.svelte`,
      barrel: true,
    },
    angular: {
      extension: typescript => `component.${typescript ? 'ts' : 'js'}`,
      componentExportStyle: 'named',
      exportedName: componentName => `${componentName}Component`,
      moduleSpecifier: componentName => `./${componentName}.component`,
      barrel: true,
    },
    solid: {
      extension: typescript => (typescript ? 'tsx' : 'jsx'),
      componentExportStyle: 'default',
      exportedName: componentName => componentName,
      moduleSpecifier: componentName => `./${componentName}`,
      barrel: true,
    },
    preact: {
      extension: typescript => (typescript ? 'tsx' : 'jsx'),
      componentExportStyle: 'default',
      exportedName: componentName => componentName,
      moduleSpecifier: componentName => `./${componentName}`,
      barrel: true,
    },
    lit: {
      extension: typescript => (typescript ? 'ts' : 'js'),
      componentExportStyle: 'named',
      exportedName: componentName => componentName,
      moduleSpecifier: componentName => `./${componentName}`,
      barrel: true,
    },
    vanilla: {
      extension: typescript => (typescript ? 'ts' : 'js'),
      componentExportStyle: 'named',
      exportedName: componentName => componentName,
      moduleSpecifier: componentName => `./${componentName}`,
      barrel: true,
    },
  });

export function getFrameworkArtifactContract(
  framework: FrameworkType
): FrameworkArtifactContract {
  return CONTRACTS[framework];
}

export function moduleSpecifierForFileName(
  fileName: string,
  framework: FrameworkType,
  typescript: boolean
): string {
  const extension = path.extname(fileName);
  const withoutExtension = extension
    ? fileName.slice(0, -extension.length)
    : fileName;
  const keepExtension =
    framework === 'vue' ||
    framework === 'svelte' ||
    (!typescript && framework === 'lit') ||
    (!typescript && framework === 'vanilla');
  const modulePath = keepExtension ? fileName : withoutExtension;
  return `./${modulePath.split(path.sep).join('/')}`;
}

export function createBarrelContent(
  framework: FrameworkType,
  componentPlans: readonly (string | BarrelExportPlan)[],
  options: BarrelContentOptions = {}
): string {
  const contract = getFrameworkArtifactContract(framework);
  const plans = componentPlans
    .map(component =>
      typeof component === 'string' ? { componentName: component } : component
    )
    .sort((left, right) =>
      left.componentName.localeCompare(right.componentName, 'en')
    );
  const sortedNames = plans.map(plan => plan.componentName);
  const generatedExports = plans
    .map(plan => {
      const componentName = plan.componentName;
      const exportStyle = plan.exportStyle ?? contract.componentExportStyle;
      const exportedName =
        plan.exportedName ?? contract.exportedName(componentName);
      const modulePath =
        plan.moduleSpecifier ?? contract.moduleSpecifier(componentName);
      return exportStyle === 'default'
        ? `export { default as ${componentName} } from '${modulePath}';`
        : `export { ${exportedName}${exportedName === componentName ? '' : ` as ${componentName}`} } from '${modulePath}';`;
    })
    .join('\n');

  const preservedExports = (options.preservedExports ?? [])
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0);
  const exports = [...preservedExports, generatedExports]
    .filter(entry => entry.length > 0)
    .join('\n');

  if (options.generatedHeader === false) {
    return `/**
 * Component index
 */

${exports}
`;
  }

  return `/**
 * SVG Components Index
 * Generated by svger-cli
 *
 * Import individual components:
 * import { ${sortedNames[0] ?? 'ComponentName'} } from './components';
 *
 * Import all components:
 * import * as Icons from './components';
 */

${exports}
`;
}
