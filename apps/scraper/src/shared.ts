/**
 * The parts of @ayooda/shared the scraper uses, compiled into the scraper's own
 * build.
 *
 * The scraper runs on plain Node as CommonJS, while @ayooda/shared is built as
 * ESM for bundlers: its package.json has no `require` export and its output
 * uses extensionless imports. `require('@ayooda/shared')` therefore throws
 * ERR_PACKAGE_PATH_NOT_EXPORTED when the job starts. Importing the source files
 * by path makes tsc emit them as CommonJS next to the scraper (see `rootDir`
 * in tsconfig.json), so nothing is resolved through the package at run time.
 *
 * Add a module here only if it has no imports outside packages/shared/src.
 */
export { deleteDocumentVectors } from '../../../packages/shared/src/pinecone-vectors'
export { installBetterStackLogging } from '../../../packages/shared/src/betterstack-logger'
export {
  isKnowledgeSyncInterval,
  knowledgeSyncRetryAt,
  nextKnowledgeSyncAt,
} from '../../../packages/shared/src/knowledge-sync'
export { embedTexts } from '../../../packages/shared/src/embeddings'
