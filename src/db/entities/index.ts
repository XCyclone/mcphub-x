import User from './User.js';
import Server from './Server.js';
import Group from './Group.js';
import SystemConfig from './SystemConfig.js';
import UserConfig from './UserConfig.js';
import OAuthClient from './OAuthClient.js';
import OAuthToken from './OAuthToken.js';
import BearerKey from './BearerKey.js';
import Activity from './Activity.js';
import BuiltinPrompt from './BuiltinPrompt.js';
import BuiltinResource from './BuiltinResource.js';

// Vector embeddings are now stored in the Qdrant vector database.
// Keep individual export for backwards compatibility (a shim constructor
// that intentionally throws a clear error when someone attempts to use it
// directly instead of going through the new vector service).
class VectorEmbeddingStub {
  constructor() {
    throw new Error(
      'VectorEmbedding entity has been replaced by the Qdrant-backed vector ' +
        'storage layer. Use qdrantService / vectorSearchService instead of the ' +
        'legacy VectorEmbedding repository.',
    );
  }
}
const VectorEmbedding = VectorEmbeddingStub as any;

// Export all entities
export default [
  User,
  Server,
  Group,
  SystemConfig,
  UserConfig,
  OAuthClient,
  OAuthToken,
  BearerKey,
  Activity,
  BuiltinPrompt,
  BuiltinResource,
];

// Export individual entities for direct use
export {
  VectorEmbedding,
  User,
  Server,
  Group,
  SystemConfig,
  UserConfig,
  OAuthClient,
  OAuthToken,
  BearerKey,
  Activity,
  BuiltinPrompt,
  BuiltinResource,
};
