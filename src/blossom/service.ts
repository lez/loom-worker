import { BlossomClient, type Signer } from "blossom-client-sdk";
import { BLOSSOM_SERVERS, BLOSSOM_MAX_RETRIES, BLOSSOM_RETRY_DELAY_MS } from "../config/constants.ts";
import type { SimpleSigner } from "applesauce-signers";
import type { EventTemplate, Event } from "nostr-tools";

export class BlossomService {
  private servers: string[];
  private clients: Map<string, BlossomClient> = new Map();
  private signer: Signer;

  constructor(applesauceSigner: SimpleSigner) {
    this.servers = BLOSSOM_SERVERS;
    
    // Wrap SimpleSigner to match Blossom's Signer interface
    this.signer = async (draft: EventTemplate): Promise<Event> => {
      return await applesauceSigner.signEvent(draft) as Event;
    };
    
    console.log(`✅ Blossom service initialized`);
    console.log(`   Servers: ${this.servers.length}`);
  }

  private getClient(server: string): BlossomClient {
    if (!this.clients.has(server)) {
      const client = new BlossomClient(server, this.signer);
      this.clients.set(server, client);
    }
    return this.clients.get(server)!;
  }

  /**
   * Download a file from Blossom
   */
  async downloadFile(url: string): Promise<string> {
    console.log(`📥 Downloading from Blossom: ${url}`);
    
    for (let attempt = 0; attempt < BLOSSOM_MAX_RETRIES; attempt++) {
      try {
        const response = await fetch(url);
        
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        
        const content = await response.text();
        console.log(`   ✅ Downloaded ${content.length} bytes`);
        return content;
        
      } catch (error) {
        console.error(`   ❌ Attempt ${attempt + 1} failed:`, error);
        
        if (attempt < BLOSSOM_MAX_RETRIES - 1) {
          await new Promise(resolve => setTimeout(resolve, BLOSSOM_RETRY_DELAY_MS));
        } else {
          throw new Error(`Failed to download from Blossom after ${BLOSSOM_MAX_RETRIES} attempts`);
        }
      }
    }
    
    throw new Error('Download failed');
  }

  /**
   * Upload a file to Blossom using the SDK
   * Returns the URL of the uploaded file
   */
  async uploadFile(content: string | Uint8Array, filename: string): Promise<string> {
    console.log(`📤 Uploading to Blossom: ${filename}`);
    
    // Convert content to File (Blossom SDK requires File, not Blob)
    const blob = typeof content === 'string'
      ? new Blob([content], { type: 'text/plain' })
      : new Blob([content], { type: 'application/octet-stream' });
    
    // Create a File from the Blob
    const file = new File([blob], filename, { type: blob.type });
    
    // Try each server until one succeeds
    const errors: string[] = [];
    for (const server of this.servers) {
      try {
        console.log(`   Trying ${server}...`);
        
        const client = this.getClient(server);
        
        // Upload using SDK
        const result = await client.uploadBlob(file);
        
        console.log(`   ✅ Successfully uploaded to ${server}`);
        console.log(`   📍 URL: ${result.url}`);
        
        return result.url;
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        errors.push(`${server}: ${errorMsg}`);
        console.error(`   ❌ Failed to upload to ${server}:`, errorMsg);
      }
    }
    
    throw new Error(`Failed to upload to any Blossom server: ${errors.join(', ')}`);
  }
}