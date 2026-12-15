/**
 * Le Studio (`site-src/studio/`) est écrit pour le navigateur : `library.ts` n'importe que le *type*
 * `Persistence`, dont `persistence.ts` nomme `IDBValidKey` (lib DOM, absente du serveur). Rien
 * d'IndexedDB n'est exécuté ici ; ce type suffit à compiler.
 */
type IDBValidKey = number | string | Date | BufferSource | IDBValidKey[];
