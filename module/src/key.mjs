// The app's private key, and its ID. The key lives in KMS, which signs with it and gives it to
// nobody. KEYS lists the KMS keys, oldest first: the newest one that holds a key
// signs, so a new one can be loaded while the old one still works.

/** The setup isn't finished: there is no app yet, or no key for it. */
export class NotReadyError extends Error {
  constructor(waiting, message) {
    super(message);
    this.name = "NotReadyError";
    this.waiting = waiting;
  }
}

let aws;
async function kms() {
  if (!aws) {
    const sdk = await import("@aws-sdk/client-kms"); // part of the Lambda runtime
    const client = new sdk.KMSClient({});
    aws = {
      describe: async (KeyId) => (await client.send(new sdk.DescribeKeyCommand({ KeyId }))).KeyMetadata.KeyState,
      sign: async (KeyId, Message) => (await client.send(new sdk.SignCommand({ KeyId, Message, MessageType: "RAW", SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256" }))).Signature,
    };
  }
  return aws;
}

export async function signer(keys, client) {
  const k = client ?? await kms();
  for (const id of [...keys].reverse()) {
    if (await k.describe(id) === "Enabled") return (data) => k.sign(id, data);
  }
  throw new NotReadyError("key", "No app key has been loaded into KMS yet. Run setup/import-key.sh.");
}

/** The App ID the setup page saved, or nothing if there is no app yet. */
export async function appId(parameter, read = readParameter) {
  if (!parameter) return undefined;
  const value = await read(parameter);
  if (value !== undefined && !/^\d+$/.test(value)) throw new Error(`${parameter} has to be the app's ID, a number`);
  return value;
}

async function readParameter(Name) {
  const { GetParameterCommand, SSMClient } = await import("@aws-sdk/client-ssm"); // part of the Lambda runtime
  try {
    return (await new SSMClient({}).send(new GetParameterCommand({ Name }))).Parameter.Value;
  } catch (e) {
    if (e.name === "ParameterNotFound") return undefined;
    throw e;
  }
}
