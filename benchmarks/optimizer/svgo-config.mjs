/**
 * Pinned SVGO 4.1.0 benchmark configurations for the SVGer optimizer baseline.
 *
 * These configurations are deliberately explicit so that benchmark results are
 * reproducible and comparable. They mirror the "like for like" tracks defined
 * in ED-SVGER-2026-03 Phase B2:
 *
 *   - default:     SVGO's `preset-default` (its documented baseline)
 *   - precision2:  `preset-default` with numeric precision pinned to 2, to
 *                  match SVGer's `aggressive` numeric precision for a fair size
 *                  check.
 *   - multipass:   `preset-default` applied twice (multipass: true), reported
 *                  as a separately labelled comparison only.
 *
 * `removeViewBox` is left at its SVGO default; we do not add it, because
 * dropping the viewBox changes scaling semantics (keeps the comparison fair).
 * `cleanupIds` is disabled so that ID rewriting does not distort the raw size
 * comparison (SVGer does not rewrite IDs yet).
 *
 * SVGO is never a runtime dependency of svger-cli; it is installed only inside
 * the isolated benchmark environment (see README.md).
 */

/** @type {import('svgo').Config} */
export const defaultConfig = {
  multipass: false,
  plugins: [
    {
      name: 'preset-default',
      params: {
        overrides: {
          cleanupIds: false,
        },
      },
    },
  ],
};

/** @type {import('svgo').Config} */
export const precision2Config = {
  multipass: false,
  plugins: [
    {
      name: 'preset-default',
      params: {
        overrides: {
          cleanupIds: false,
          cleanupNumericValues: { floatPrecision: 2 },
          convertPathData: { floatPrecision: 2 },
        },
      },
    },
  ],
};

/** @type {import('svgo').Config} */
export const multipassConfig = {
  multipass: true,
  plugins: [
    {
      name: 'preset-default',
      params: { overrides: { cleanupIds: false } },
    },
  ],
};

export const configs = {
  default: defaultConfig,
  precision2: precision2Config,
  multipass: multipassConfig,
};
