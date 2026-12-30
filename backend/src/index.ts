import {cleanupTransportAttempts} from '../../src/core/transport-budget.js';
import {logAsyncHealth,logBrokerHealth} from '../../src/core/async-observability.js';
import { verifyTelegramInitData, MiniAppError } from "../../src/telegram-auth.js";
import miniappHtml from "../../web/miniapp.html";
import { XeptionGateway, settingsFromEnv } from "../../src/xeption-gateway.js";
import { dispatchXeptionWhatsApp } from "../../src/core/dispatch.js";
import { dispatchAtelierMeta, verifyAtelierIngestCredential } from "../../src/core/meta-cloud.js";
import {dispatchEmail,type EmailEnv} from '../../src/core/email-dispatch.js';
import {cleanupEmailReceipts} from '../../src/core/email-receipts.js';
import {dispatchWhatsAppDirect,WHATSAPP_DIRECT_ROUTE,type WhatsAppDirectEnv} from '../../src/core/whatsapp-direct-dispatch.js';
import {cleanupDirectReceipts} from '../../src/core/whatsapp-direct-receipts.js';
import {dispatchTelegram,TELEGRAM_ROUTE,cleanupTelegramReceipts,type TelegramDispatchEnv} from '../../src/core/telegram-dispatch.js';
import {dispatchAsyncTelegram,executeAsyncTelegram,ASYNC_TELEGRAM_ROUTE,type AsyncTelegramEnv} from '../../src/core/async-telegram.js';
import {consumeAsyncBatch,pumpAsyncOutbox,PRODUCTION_QUEUE_NAMES,ASYNC_QUEUE_NAMES,type QueueBindings} from '../../src/core/async-queue-transport.js';
import type {QueueProducer} from '../../src/core/async-outbox.js';
import {sendSmtpEmail} from './email-smtp.js';
import {dispatchWhatsApp,WHATSAPP_ROUTE} from '../../src/core/whatsapp-dispatch.js';
import {handleGroupWebhook,handleGroupAdmin,type NotifyDatabase} from "../../src/core/group-routing.js";
import {handleStaffAction,cleanupStaffActions,STAFF_ACTION_EVENTS} from '../../src/core/whatsapp-staff-actions.js';
import {runWahaWatchdog} from "../../src/core/waha-watchdog.js";
import {handleTenantRegistry} from '../../src/core/tenant-registry.js';
import {catchUpInbound} from '../../src/core/tenant-catchup.js';
import {handleWahaInbound,handleMetaWebhook,handleMedia,cleanupInbound,type TenantInboundEnv} from '../../src/core/tenant-inbound.js';
import {handleTenantMessages,cleanupOutbound} from '../../src/core/tenant-messages.js';
import {handleOpsAlert,cleanupOpsAlerts,reportUnresolvedAlerts} from '../../src/core/ops-alerts.js';
import {handleTenantSchedules,handleEntitlementEvent,runTenantJobs,type TenantJobsEnv} from '../../src/core/tenant-jobs.js';

type AssetFetcher = { fetch(request: Request): Promise<Response> };
interface Env extends EmailEnv, WhatsAppDirectEnv, TelegramDispatchEnv, AsyncTelegramEnv, TenantInboundEnv, TenantJobsEnv {
  NOTIFY_ASYNC_CRITICAL?: QueueProducer;
  NOTIFY_ASYNC_BULK?: QueueProducer;
  ASSETS: AssetFetcher;
  MINIAPP_ENABLED?: string;
  MINIAPP_WRITES_ENABLED?: string;
  TELEGRAM_BOT_TOKEN?: string;
  XEPTION_SUPABASE_URL?: string;
  XEPTION_SUPABASE_ANON_KEY?: string;
  XEPTION_SUPABASE_SERVICE_ROLE_KEY?: string;
  XEPTION_SITE_URL?: string;
  XEPTION_MINIAPP_EDGE_URL?: string;
  WAHA_DISPATCH_ENABLED?: string;
  WHATSAPP_PROJECTS_JSON?: string;
  XEPTION_NOTIFY_INGEST_KEY?: string;
  ATELIER_META_DISPATCH_ENABLED?: string;
  ATELIER_META_DISPATCH_MODE?: string;
  ATELIER_META_PILOT_RECIPIENTS?: string;
  ATELIER_NOTIFY_INGEST_KEY?: string;
  ATELIER_META_APPROVED_TEMPLATES?: string;
  META_CLOUD_ACCESS_TOKEN?: string;
  META_CLOUD_PHONE_NUMBER_ID?: string;
  META_CLOUD_API_VERSION?: string;
  WAHA_BASE_URL?: string;
  WAHA_API_KEY?: string;
  WAHA_SESSION?: string;
  WAHA_STAFF_GROUP_ID?: string;
  WAHA_FALLBACK_PROJECTS?: string;
  WAHA_ROUTING_REQUIRED?: string;
  WAHA_EVENT_GROUPS_JSON?: string;
  WAHA_WEBHOOK_HMAC_KEY?: string;
  NOTIFY_ADMIN_KEY?: string;
  NOTIFY_DB?: NotifyDatabase;
  OPS_TELEGRAM_CHAT_ID?: string;
}

function reply(body: object, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  }});
}

async function bodyJson(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new MiniAppError(415, "JSON_REQUIRED");
  }
  if (Number(request.headers.get("content-length") || 0) > 8192) {
    throw new MiniAppError(413, "BODY_TOO_LARGE");
  }
  const raw = await request.text();
  if (raw.length > 8192) throw new MiniAppError(413, "BODY_TOO_LARGE");
  try {
    const decoded: unknown = JSON.parse(raw);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw Error("object required");
    return decoded as Record<string, unknown>;
  } catch { throw new MiniAppError(400, "INVALID_JSON"); }
}

function staticPath(path: string): string | null {
  if (path === "/miniapp" || path === "/miniapp/") return "/miniapp.html";
  if (path === "/miniapp/app.js") return "/app.js";
  if (path === "/miniapp/styles.css") return "/styles.css";
  if (path === "/miniapp/logo.png") return "/logo.png";
  return null;
}

const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function handleRequest(request: Request, env: Env, fetchImpl: typeof fetch = fetch, context?: Pick<ExecutionContext, 'waitUntil'>): Promise<Response> {
  try {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/health") {
      return reply({status:"ok",service:"trigenys-notify",version:"0.1.0",wahaNetworkDiagnostics:"classification-v1",wahaFetchReceiver:"unbound-v1",whatsappRouting:"multigroup-v1",whatsappRegistry:env.NOTIFY_DB?'d1':'unavailable'});
    }
    const staticFile = staticPath(path);
    if (request.method === "GET" && staticFile) {
      const assetUrl = new URL(staticFile, url.origin);
      const served = staticFile === "/miniapp.html"
        ? new Response(miniappHtml, {status:200,headers:{"content-type":"text/html; charset=utf-8"}})
        : await env.ASSETS.fetch(new Request(assetUrl, request));
      const headers = new Headers(served.headers);
      headers.set("cache-control", "no-store");
      headers.set("x-content-type-options", "nosniff");
      headers.set("referrer-policy", "no-referrer");
      headers.set("content-security-policy",
        "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
        "connect-src 'self' " +
        (env.XEPTION_SUPABASE_URL && /^https:\/\//.test(env.XEPTION_SUPABASE_URL)
          ? new URL(env.XEPTION_SUPABASE_URL).origin : "") +
        "; img-src 'self' data: https://res.cloudinary.com; frame-ancestors https://web.telegram.org https://webk.telegram.org https://webz.telegram.org; base-uri 'none'; form-action 'self'");
      return new Response(served.body, { status: served.status, headers });
    }
    if (path === "/v1/whatsapp/groups/webhook") {
      if(env.NOTIFY_TENANTS_ENABLED!=='true')return handleGroupWebhook(request,env,{events:STAFF_ACTION_EVENTS,
        handle:data=>handleStaffAction(data,env,fetchImpl)});
      // Tenant platform on: direct messages to a session attached to a product are routed to that
      // product; everything else keeps the staff path, including its WAHA_SESSION check.
      return handleGroupWebhook(request,env,{events:STAFF_ACTION_EVENTS,maxBodyBytes:262144,checksSession:true,
        handle:async (data,source)=>{
          const routed=await handleWahaInbound(data,env,url.origin,fetchImpl);
          if(routed)return routed;
          if(!source.isDefault)return reply({ignored:true},200);
          const session=(data as {session?:unknown}|null)?.session;
          if(env.WAHA_SESSION&&session!==env.WAHA_SESSION)return reply({error:"UNKNOWN_SESSION"},400);
          return handleStaffAction(data,env,fetchImpl);
        }});
    }
    if (path === "/v1/meta/webhook") return handleMetaWebhook(request,env,fetchImpl);
    if (path === "/v1/messages") return handleTenantMessages(request,env,fetchImpl);
    if (path === "/v1/alerts") return handleOpsAlert(request,env,fetchImpl);
    if (path === "/v1/events/entitlement") return handleEntitlementEvent(request,env);
    if (path.startsWith("/v1/media/")) {
      if(env.NOTIFY_TENANTS_ENABLED!=='true'||request.method!=='GET')return reply({error:{code:"not_found",message:"not found"}},404);
      return handleMedia(request,env,path.slice("/v1/media/".length),fetchImpl);
    }
    if (path.startsWith("/v1/tenants/") || path.startsWith("/v1/admin/products/") || path.startsWith("/v1/admin/endpoints/")) {
      const scheduled=await handleTenantSchedules(request,env,path,fetchImpl);
      if(scheduled)return scheduled;
      const registry=await handleTenantRegistry(request,env,path,c=>context?.waitUntil(catchUpInbound(env,c,new URL(request.url).origin,fetchImpl)
        .then(()=>undefined,()=>console.warn(JSON.stringify({event:'notify.inbound_catchup_unavailable'})))));
      if(registry)return registry;
    }
    if (path === "/v1/whatsapp/groups" || path === "/v1/whatsapp/groups/import" || path === "/v1/whatsapp/groups/sync" || path === "/v1/whatsapp/routes") {
      return handleGroupAdmin(request,env,fetchImpl);
    }
    // Standalone server-to-server product notifications. Never touch the
    // Telegram Mini App or its Xeption-specific authentication.
    if (/^\/v1\/dispatch\/[a-z][a-z0-9-]{1,48}\/email$/.test(path)) {
      return dispatchEmail(request,env,sendSmtpEmail);
    }
    if (ASYNC_TELEGRAM_ROUTE.test(path)) {
      return dispatchAsyncTelegram(request,env);
    }
    if (TELEGRAM_ROUTE.test(path)) {
      return dispatchTelegram(request,env,fetchImpl);
    }
    if (WHATSAPP_DIRECT_ROUTE.test(path)) {
      return dispatchWhatsAppDirect(request,env,fetchImpl);
    }
    if (path === "/v1/dispatch/xeption/whatsapp") {
      return dispatchXeptionWhatsApp(request,env,fetchImpl);
    }
    if (path === "/v1/dispatch/atelier/credential-check") {
      return verifyAtelierIngestCredential(request,env);
    }
    if (path === "/v1/dispatch/atelier/whatsapp") {
      return dispatchAtelierMeta(request,env,fetchImpl);
    }
    // Generic per-project group route; product-specific routes above keep precedence.
    if (WHATSAPP_ROUTE.test(path)) {
      return dispatchWhatsApp(request,env,fetchImpl);
    }
    if (!path.startsWith("/v1/miniapp/")) return reply({error:"NOT_FOUND"},404);
    // Optional delegated adapter: Xeption verifies Telegram initData and executes
    // Xeption operations with secrets it already owns. Notify keeps the web UI.
    if (env.XEPTION_MINIAPP_EDGE_URL) {
      const base = new URL(env.XEPTION_MINIAPP_EDGE_URL);
      if (base.protocol !== "https:" || !/^[a-z0-9-]+\.supabase\.co$/.test(base.hostname) ||
          !base.pathname.endsWith("/functions/v1/telegram-miniapp-api")) {
        throw new MiniAppError(503, "INVALID_XEPTION_EDGE_TARGET");
      }
      const resource = path.slice("/v1/miniapp/".length);
      const methods: Record<string, string> = {
        "public-config":"GET", session:"GET", items:"GET",
        link:"POST", ack:"POST", "troc-action":"POST",
        "marketplace-sold":"POST",
        restock:"POST"
      };
      if (!Object.hasOwn(methods,resource) || methods[resource] !== request.method) {
        return reply({error:"NOT_FOUND"},404);
      }
      const upstream = new URL(base.href.replace(/\/+$/, "") + "/" + resource);
      if (resource === "items") upstream.searchParams.set("category",url.searchParams.get("category") || "alerts");
      let payload: string | undefined;
      if (request.method === "POST") {
        if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
          throw new MiniAppError(415,"JSON_REQUIRED");
        }
        payload = await request.text();
        if (payload.length > 8192) throw new MiniAppError(413,"BODY_TOO_LARGE");
      }
      const upstreamResponse = await fetchImpl(upstream.href, {
        method: request.method,
        headers: {
          "x-telegram-init-data":request.headers.get("x-telegram-init-data") || "",
          ...(payload !== undefined ? {"content-type":"application/json"} : {})
        },
        body:payload,
        signal:AbortSignal.timeout(12000)
      });
      const h = new Headers({
        "content-type":"application/json; charset=utf-8",
        "cache-control":"no-store",
        "x-content-type-options":"nosniff",
        "referrer-policy":"no-referrer"
      });
      return new Response(upstreamResponse.body,{status:upstreamResponse.status,headers:h});
    }
    const settings = settingsFromEnv(env as unknown as NodeJS.ProcessEnv);
    const gateway = new XeptionGateway(settings, fetchImpl);
    if (!gateway.isConfigured()) throw new MiniAppError(503,"MINIAPP_NOT_CONFIGURED");

    if (request.method === "GET" && path === "/v1/miniapp/public-config") {
      return reply({
        supabaseUrl:settings.supabaseUrl, supabaseAnonKey:settings.supabaseAnonKey,
        xeptionSiteUrl:settings.xeptionSiteUrl, writesEnabled:settings.writesEnabled
      });
    }

    const initData = request.headers.get("x-telegram-init-data") || "";
    const telegram = verifyTelegramInitData(initData,settings.botToken);

    if (request.method === "POST" && path === "/v1/miniapp/link") {
      const input = await bodyJson(request);
      if (typeof input.xeptionAccessToken !== "string") throw new MiniAppError(400,"XEPTION_TOKEN_REQUIRED");
      const staff = await gateway.linkTelegram(telegram.id,input.xeptionAccessToken);
      return reply({linked:true,staff:{name:staff.name,role:staff.role},telegramName:telegram.displayName});
    }
    if (request.method === "GET" && path === "/v1/miniapp/session") {
      try {
        const staff = await gateway.requireLinkedStaff(telegram.id);
        return reply({linked:true,staff:{name:staff.name,role:staff.role},telegramName:telegram.displayName});
      } catch(error) {
        if (error instanceof MiniAppError && error.code === "LINK_XEPTION_ACCOUNT") {
          return reply({linked:false,telegramName:telegram.displayName});
        }
        throw error;
      }
    }
    if (request.method === "GET" && path === "/v1/miniapp/items") {
      const staff = await gateway.requireLinkedStaff(telegram.id);
      const category = url.searchParams.get("category") || "alerts";
      return reply({category,items:await gateway.list(category,staff)});
    }
    if (request.method === "POST" && path === "/v1/miniapp/ack") {
      const staff = await gateway.requireLinkedStaff(telegram.id);
      const input = await bodyJson(request);
      if (typeof input.id !== "string" || !UUID_RE.test(input.id)) throw new MiniAppError(400,"INVALID_NOTIFICATION_ID");
      return reply({acknowledged:await gateway.acknowledge(input.id,staff.telegramUserId)});
    }
    if (request.method === "POST" && path === "/v1/miniapp/troc-action") {
      const staff = await gateway.requireLinkedStaff(telegram.id);
      const input = await bodyJson(request);
      if (typeof input.id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.id) ||
        (input.action !== "contacted" && input.action !== "refused") ||
        (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 300))) {
        throw new MiniAppError(400,"INVALID_TROC_ACTION");
      }
      if (input.action === "refused" && (typeof input.reason !== "string" || input.reason.trim().length < 5)) {
        throw new MiniAppError(400,"REJECTION_REASON_REQUIRED");
      }
      return reply(await gateway.trocAction(input.id,input.action,input.reason as string | undefined,staff));
    }
    if (request.method === "POST" && path === "/v1/miniapp/marketplace-sold") {
      const staff = await gateway.requireLinkedStaff(telegram.id);
      const input = await bodyJson(request);
      if (typeof input.id !== "string" || !UUID_RE.test(input.id)) throw new MiniAppError(400,"INVALID_LISTING_ID");
      return reply({changed:await gateway.markMarketplaceSold(input.id,staff)});
    }
    return reply({error:"NOT_FOUND"},404);
  } catch(error) {
    if (error instanceof MiniAppError) return reply({error:error.code},error.status);
    console.error("miniapp.worker_failed");
    return reply({error:"INTERNAL_ERROR"},500);
  }
}
// Cloudflare calls fetch(request, env, executionContext). Never pass the
// ExecutionContext as handleRequest's optional fetch implementation.
export default {
  fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, undefined, context);
  },
  async queue(batch:MessageBatch<unknown>,env:Env):Promise<void>{
    // A disabled/unconfigured pilot must not consume or acknowledge pending work.
    if(env.NOTIFY_ASYNC_ENABLED!=='true'||!env.NOTIFY_DB){batch.retryAll({delaySeconds:60});return;}
    const queueEnv=(env as Env & {NOTIFY_ASYNC_QUEUE_ENV?:string}).NOTIFY_ASYNC_QUEUE_ENV;
    const topology=queueEnv==='production'?PRODUCTION_QUEUE_NAMES:queueEnv==='staging'?ASYNC_QUEUE_NAMES:null;
    if(!topology){batch.retryAll({delaySeconds:60});return;}
    const stats=await consumeAsyncBatch(env.NOTIFY_DB,batch,claim=>executeAsyncTelegram(claim,env),Date.now,topology);
    console.info('notify.async_batch',stats);
  },
  scheduled(event:ScheduledController,env:Env,context:ExecutionContext):void{
    if(env.NOTIFY_ASYNC_ENABLED==='true'&&env.NOTIFY_DB&&env.NOTIFY_ASYNC_CRITICAL&&env.NOTIFY_ASYNC_TRANSACTIONAL&&env.NOTIFY_ASYNC_BULK){
      const queues:QueueBindings={critical:env.NOTIFY_ASYNC_CRITICAL,transactional:env.NOTIFY_ASYNC_TRANSACTIONAL,bulk:env.NOTIFY_ASYNC_BULK};
      context.waitUntil(logBrokerHealth(queues).catch(()=>{console.warn('notify.broker_health_unavailable');}));
      context.waitUntil(pumpAsyncOutbox(env.NOTIFY_DB,queues).then(stats=>{
        console.info('notify.async_pump',stats);
        return logAsyncHealth(env.NOTIFY_DB!);
      }).catch(()=>{console.warn('notify.async_pump_unavailable');}));
    }
    if(env.NOTIFY_DB)context.waitUntil(cleanupEmailReceipts(env.NOTIFY_DB).catch(()=>{
      console.warn('notify.email_receipt_cleanup_unavailable');
    }));
    if(env.NOTIFY_DB)context.waitUntil(cleanupStaffActions(env.NOTIFY_DB).catch(()=>{
      console.warn('notify.staff_action_cleanup_unavailable');
    }));
    if(env.NOTIFY_DB)context.waitUntil(cleanupDirectReceipts(env.NOTIFY_DB).catch(()=>{
      console.warn('notify.whatsapp_direct_receipt_cleanup_unavailable');
    }));
    if(env.NOTIFY_DB)context.waitUntil(cleanupTelegramReceipts(env.NOTIFY_DB).catch(()=>{
      console.warn('notify.telegram_receipt_cleanup_unavailable');
    }));
    if(env.NOTIFY_DB&&env.NOTIFY_TRANSPORT_BUDGET_ENABLED==='true')context.waitUntil(cleanupTransportAttempts(env.NOTIFY_DB).catch(()=>{
      console.warn('notify.transport_budget_cleanup_unavailable');
    }));
    if(env.NOTIFY_DB&&env.NOTIFY_TENANTS_ENABLED==='true'){
      const db=env.NOTIFY_DB;
      context.waitUntil(runTenantJobs(env,fetch,event.scheduledTime)
        .then(stats=>{if(stats.created||stats.ran)console.info('notify.tenant_jobs',stats);})
        .catch(()=>{console.warn('notify.tenant_jobs_unavailable');}));
      context.waitUntil(Promise.all([cleanupInbound(db),cleanupOutbound(db),cleanupOpsAlerts(db)]).catch(()=>{
        console.warn('notify.tenant_cleanup_unavailable');
      }));
      context.waitUntil(reportUnresolvedAlerts(env,fetch).catch(()=>{
        console.warn('notify.ops_alert_unresolved_unavailable');
      }));
    }
    // Group sync plus outage alerting on Telegram (see src/core/waha-watchdog.ts).
    context.waitUntil(runWahaWatchdog(env,event.scheduledTime).catch(()=>{
      console.warn('notify.waha_scheduled_discovery_unavailable');
    }));
  }
} satisfies ExportedHandler<Env>;

