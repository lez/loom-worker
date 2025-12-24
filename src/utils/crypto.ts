import { nip44 } from "nostr-tools";

/**
 * Decrypt a NIP-44 encrypted value
 * @param senderPubkey - The public key of the sender (hex format)
 * @param ciphertext - The NIP-44 encrypted ciphertext
 * @param privateKey - The recipient's private key (Uint8Array)
 * @returns The decrypted plaintext
 */
export function decryptNip44(
  senderPubkey: string,
  ciphertext: string,
  privateKey: Uint8Array
): string {
  try {
    const conversationKey = nip44.v2.utils.getConversationKey(privateKey, senderPubkey);
    const plaintext = nip44.v2.decrypt(ciphertext, conversationKey);
    return plaintext;
  } catch (error) {
    console.error('NIP-44 decryption failed:', error);
    throw new Error(`Failed to decrypt secret value: ${error}`);
  }
}

/**
 * Decrypt multiple secret tags from a job request
 * @param secretTags - Array of secret tags from the event
 * @param senderPubkey - The public key of the job requester
 * @param privateKey - The worker's private key
 * @returns Record of decrypted secrets
 */
export function decryptSecrets(
  secretTags: string[][],
  senderPubkey: string,
  privateKey: Uint8Array
): Record<string, string> {
  const secrets: Record<string, string> = {};
  
  for (const tag of secretTags) {
    if (tag[0] !== 'secret' || tag.length < 3) {
      continue;
    }
    
    const key = tag[1];
    const encryptedValue = tag[2];
    
    try {
      const decryptedValue = decryptNip44(senderPubkey, encryptedValue, privateKey);
      secrets[key] = decryptedValue;
      console.log(`   🔓 Decrypted secret: ${key}`);
    } catch (error) {
      console.error(`   ❌ Failed to decrypt secret ${key}:`, error);
      // Continue with other secrets even if one fails
    }
  }
  
  return secrets;
}