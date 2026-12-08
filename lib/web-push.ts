import crypto from "crypto";
import webpush from "web-push";
import { prisma } from "@/lib/prisma";

export interface WebPushPayload {
  title: string;
  body: string;
  url?: string;
  icon?: string;
  tag?: string;
}

const DEFAULT_VAPID_PUBLIC_KEY =
  "BGZYRSOOiM424bgqk0oHsYqcDNYtWpMwbXpAcUk5DT98o3cL1nmHke_gfOSBI9dLdshvfgj9cM-xyc8BwYMNXag";
const DEFAULT_VAPID_PRIVATE_KEY =
  "xVSvu-Ah_aOslFNBicBbP37eJmwXTF6oXMElAB_3-B8";
const DEFAULT_VAPID_SUBJECT = "mailto:contact@priere-icc.com";

let isVapidConfigured = false;
let resolvedPublicKey: string | null = null;

function cleanString(val: string | undefined): string {
  if (!val) return "";
  return val.trim().replace(/^["']|["']$/g, "");
}

// Vérifie qu'une clé publique VAPID (base64url) est valide (65 octets décodés commençant par 0x04)
function isValidVapidPublicKey(key: string): boolean {
  try {
    const buf = Buffer.from(key, "base64url");
    return buf.length === 65 && buf[0] === 4;
  } catch {
    return false;
  }
}

// Vérifie que la clé privée correspond bien à la clé publique (sinon Apple/Google renvoient 403)
function isMatchingVapidPair(publicKey: string, privateKey: string): boolean {
  try {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
    return ecdh.getPublicKey().toString("base64url") === publicKey;
  } catch {
    return false;
  }
}

// Choisit la paire VAPID de façon atomique : soit la paire de l'environnement (si complète et cohérente),
// soit la paire par défaut. On ne mélange jamais une clé publique d'une paire avec la clé privée d'une autre.
function resolveVapidPair(): { publicKey: string; privateKey: string } {
  const envPublic = cleanString(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);
  const envPrivate = cleanString(process.env.VAPID_PRIVATE_KEY);

  if (isValidVapidPublicKey(envPublic) && envPrivate && isMatchingVapidPair(envPublic, envPrivate)) {
    return { publicKey: envPublic, privateKey: envPrivate };
  }

  if (envPublic || envPrivate) {
    console.warn(
      "[WebPush] Paire VAPID de l'environnement incomplète ou incohérente : utilisation de la paire par défaut."
    );
  }
  return { publicKey: DEFAULT_VAPID_PUBLIC_KEY, privateKey: DEFAULT_VAPID_PRIVATE_KEY };
}

// Clé publique réellement utilisée pour signer : le client DOIT s'abonner avec celle-ci
export function getVapidPublicKey(): string {
  if (!resolvedPublicKey) resolvedPublicKey = resolveVapidPair().publicKey;
  return resolvedPublicKey;
}

// Initialisation paresseuse (lazy) pour éviter toute erreur au chargement des modules lors du build Next.js
function ensureVapidConfigured(): boolean {
  if (isVapidConfigured) return true;

  const { publicKey, privateKey } = resolveVapidPair();
  resolvedPublicKey = publicKey;
  const subject = cleanString(process.env.VAPID_SUBJECT) || DEFAULT_VAPID_SUBJECT;

  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    isVapidConfigured = true;
    return true;
  } catch (error) {
    console.warn("[WebPush] Avertissement initialisation VAPID :", error);
    return false;
  }
}

export interface WebPushResult {
  total: number;
  sent: number;
  failed: number;
}

// Codes indiquant un abonnement inutilisable : 404/410 = expiré/révoqué,
// 403 = abonnement créé avec une autre clé VAPID (il sera recréé à la prochaine ouverture de l'app)
const DEAD_SUBSCRIPTION_CODES = new Set([403, 404, 410]);

// Envoyer une notification Push native à un utilisateur spécifique (sur tous ses appareils enregistrés)
export async function sendWebPushToUser(
  userId: string,
  payload: WebPushPayload
): Promise<WebPushResult> {
  const result: WebPushResult = { total: 0, sent: 0, failed: 0 };
  if (!ensureVapidConfigured()) {
    console.warn("[WebPush] VAPID non configuré, notification ignorée.");
    return result;
  }

  try {
    const subscriptions = await prisma.pushSubscription.findMany({
      where: { userId },
    });

    result.total = subscriptions.length;
    if (subscriptions.length === 0) return result;

    const notificationPayload = JSON.stringify({
      title: payload.title,
      body: payload.body,
      url: payload.url || "/dashboard",
      icon: payload.icon || "/icons/icon-192x192.png",
      tag: payload.tag ? `${payload.tag}-${Date.now()}` : `icc-${Date.now()}`,
    });

    const pushOptions = {
      TTL: 86400, // 24 heures de rétention
      urgency: "high" as const, // Priorité maximale (APNs apns-priority: 10 pour affichage immédiat)
    };

    const sendPromises = subscriptions.map(async (sub) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          notificationPayload,
          pushOptions
        );
        result.sent++;
      } catch (err: unknown) {
        result.failed++;
        const error = err as { statusCode?: number; body?: string };
        if (error.statusCode && DEAD_SUBSCRIPTION_CODES.has(error.statusCode)) {
          console.log(
            `[WebPush] Abonnement inutilisable supprimé: ${sub.id} (code ${error.statusCode}) ${error.body ?? ""}`
          );
          await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
        } else {
          console.error(`[WebPush] Erreur d'envoi pour sub ${sub.id} (code ${error.statusCode}):`, err);
        }
      }
    });

    await Promise.all(sendPromises);
  } catch (error) {
    console.error("[WebPush] Erreur sendWebPushToUser:", error);
  }
  return result;
}

// Envoyer une notification Push native à tous les utilisateurs abonnés
export async function sendWebPushToAll(payload: WebPushPayload) {
  if (!ensureVapidConfigured()) {
    console.warn("[WebPush] VAPID non configuré, notification broadcast ignorée.");
    return;
  }

  try {
    const subscriptions = await prisma.pushSubscription.findMany();
    if (subscriptions.length === 0) return;

    const notificationPayload = JSON.stringify({
      title: payload.title,
      body: payload.body,
      url: payload.url || "/dashboard",
      icon: payload.icon || "/icons/icon-192x192.png",
      tag: payload.tag ? `${payload.tag}-${Date.now()}` : `icc-broadcast-${Date.now()}`,
    });

    const pushOptions = {
      TTL: 86400,
      urgency: "high" as const,
    };

    for (const sub of subscriptions) {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          notificationPayload,
          pushOptions
        );
      } catch (err: unknown) {
        const error = err as { statusCode?: number };
        if (error.statusCode && DEAD_SUBSCRIPTION_CODES.has(error.statusCode)) {
          await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
        }
      }
    }
  } catch (error) {
    console.error("[WebPush] Erreur broadcast push:", error);
  }
}
