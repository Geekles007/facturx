/**
 * La version du SDK que les factures émises consignent (`factures.sdk_version`) : celle de
 * `packages/facturx/package.json`, lue à la construction (le bundle l'embarque, comme le SDK).
 */
import pkg from '../../../packages/facturx/package.json' with { type: 'json' };

export const SDK_VERSION: string = pkg.version;
