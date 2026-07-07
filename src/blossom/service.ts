import {
  Actions,
  createUploadAuth,
  type Signer,
  type EventTemplate,
  type SignedEvent,
} from "blossom-client-sdk";
import { BLOSSOM_SERVERS, BLOSSOM_MAX_RETRIES, BLOSSOM_RETRY_DELAY_MS } from "../config/env.ts";

export class BlossomService {
  private servers: string[];
  private signer: Signer;

  constructor(applesauceSigner: any) {
    this.servers = BLOSSOM_SERVERS;

    // Wrap SimpleSigner to match Blossom's Signer interface
    this.signer = async (draft: EventTemplate): Promise<SignedEvent> => {
      return await applesauceSigner.signEvent(draft) as SignedEvent;
    };

    console.log(`✅ Blossom service initialized`);
    console.log(`   Servers: ${this.servers.length}`);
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
    
    // Convert content to File (Blossom SDK requires a Blob/File)
    const type = typeof content === 'string' ? 'text/plain' : 'application/octet-stream';
    const blob = new Blob([content as BlobPart], { type });
    const file = new File([blob], filename, { type });

    // Try each server until one succeeds
    const errors: string[] = [];
    for (const server of this.servers) {
      try {
        console.log(`   Trying ${server}...`);

        // blossom-client-sdk v5: functional API. Sign an upload auth event
        // (BUD-06) per server via onAuth using our wrapped signer.
        const result = await Actions.uploadBlob(server, file, {
          onAuth: (_server, sha256) =>
            createUploadAuth(this.signer, sha256, { type: 'upload' }),
        });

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