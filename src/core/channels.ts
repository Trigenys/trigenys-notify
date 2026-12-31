/**
 * Stateless adapters. NEVER claim a delivery or schedule retries here.
 * Xeption continues to use its existing notify-staff sender until an
 * explicitly coordinated channel-by-channel cutover.
 */
import type {SafeStaffMessage} from "./contracts.js";
import {wahaResponseMessageId} from "./waha-message-id.js";
export interface DeliveryResult {
  accepted:boolean;
  retryable:boolean;
  code:"ACCEPTED"|"PROVIDER_REJECTED"|"RATE_LIMITED"|"PROVIDER_UNAVAILABLE"|"NETWORK_ERROR"|"NETWORK_TIMEOUT"|"NETWORK_TRANSPORT";
  status?:number;
  /** Provider message key when the provider returned one (WAHA only). */
  providerMessageId?:string;
}
export interface ChannelAdapter {
  readonly id:"telegram"|"whatsapp_waha";
  send(message:SafeStaffMessage):Promise<DeliveryResult>;
}
export function httpsOrigin(value:string):URL {
  const url=new URL(value);
  if (url.protocol!=="https:" || url.username || url.password ||
      url.search || url.hash || url.port || (url.pathname!=="/" && url.pathname!==""))
    throw new Error("CHANNEL_HTTPS_ORIGIN_REQUIRED");
  return url;
}
function result(status:number):DeliveryResult {
  if(status>=200 && status<300) return {accepted:true,retryable:false,code:"ACCEPTED",status};
  if(status===429)return {accepted:false,retryable:true,code:"RATE_LIMITED",status};
  if(status>=500)return {accepted:false,retryable:true,code:"PROVIDER_UNAVAILABLE",status};
  return {accepted:false,retryable:false,code:"PROVIDER_REJECTED",status};
}
function networkError():DeliveryResult{return {accepted:false,retryable:true,code:"NETWORK_ERROR"};}
export function renderStaffMessage(message:SafeStaffMessage):string {
  const text=message.title+"\n\n"+message.body+
    (message.actionUrl?"\n\n🔗 "+(message.actionLabel?message.actionLabel+'\n':'')+message.actionUrl:"");
  return text.slice(0,3500);
}
export interface WahaConfig {baseUrl:string;apiKey:string;session:string;groupChatId:string;}
/** Transport settings shared by group and individual WAHA deliveries. */
export interface WahaTextTarget {baseUrl:string;apiKey:string;session:string;chatId:string;
  /** Extra headers of a non-default WAHA instance (Cloudflare Access); absent = historical request. */
  headers?:Readonly<Record<string,string>>;}
export const WAHA_GROUP_CHAT_PATTERN=/^[0-9-]+@g\.us$/;
export const WAHA_INDIVIDUAL_CHAT_PATTERN=/^[1-9][0-9]{7,14}@c\.us$/;
/** Builds the sendText endpoint once; a chat id that matches neither pattern is refused. */
export function wahaTextEndpoint(target:WahaTextTarget):string {
  if(!target.apiKey || target.apiKey.length<8)throw new Error("WAHA_API_KEY_REQUIRED");
  if(!/^[A-Za-z0-9_-]{1,48}$/.test(target.session))throw new Error("WAHA_SESSION_INVALID");
  if(!WAHA_GROUP_CHAT_PATTERN.test(target.chatId) && !WAHA_INDIVIDUAL_CHAT_PATTERN.test(target.chatId))
    throw new Error("WAHA_CHAT_INVALID");
  return new URL("/api/sendText",httpsOrigin(target.baseUrl)).href;
}
/**
 * Stateless WAHA text send with the shared result mapping; never logs ids, keys or text.
 * `replyTo` (a serialized WAHA message id) posts the text as a quoted reply; omitted, the
 * request body is exactly the historical one.
 */
export async function sendWahaText(target:WahaTextTarget,text:string,http:typeof fetch=fetch,endpoint=wahaTextEndpoint(target),replyTo?:string):Promise<DeliveryResult> {
  const startedAt=Date.now();
  try {
    // Cloudflare workerd requires the native fetch receiver to be undefined/global.
    // Calling it as this.http(...) causes an immediate TypeError: Illegal invocation.
    const response=await http(endpoint,{
      method:"POST",
      headers:{...target.headers,"content-type":"application/json","accept":"application/json","X-Api-Key":target.apiKey},
      body:JSON.stringify({session:target.session,chatId:target.chatId,text,linkPreview:false,
        ...(replyTo?{reply_to:replyTo}:{})}),
      // A redirect would carry X-Api-Key and Access headers to another origin.
      signal:AbortSignal.timeout(25000),redirect:"manual"
    });
    const outcome=result(response.status);
    if(!outcome.accepted)return outcome;
    const providerMessageId=await wahaResponseMessageId(response);
    return providerMessageId?{...outcome,providerMessageId}:outcome;
  } catch(error) {
    // Avoid logging raw error messages, request bodies, URLs, chat IDs
    // or provider keys. Keep only a low-cardinality failure category.
    const name=error instanceof Error?error.name:"";
    const code=name==="TimeoutError"||name==="AbortError"
      ?"NETWORK_TIMEOUT":name==="TypeError"?"NETWORK_TRANSPORT":"NETWORK_ERROR";
    console.warn("notify.waha_transport_failed",{
      category:code,elapsedMs:Date.now()-startedAt
    });
    return {accepted:false,retryable:true,code};
  }
}
export class WahaAdapter implements ChannelAdapter {
  readonly id="whatsapp_waha" as const;
  private readonly endpoint:string;
  constructor(private readonly config:WahaConfig,private readonly http:typeof fetch=fetch) {
    if(!WAHA_GROUP_CHAT_PATTERN.test(config.groupChatId))throw new Error("WAHA_GROUP_REQUIRED");
    this.endpoint=wahaTextEndpoint({...config,chatId:config.groupChatId});
  }
  send(message:SafeStaffMessage):Promise<DeliveryResult> {
    return this.sendText(renderStaffMessage(message));
  }
  /** Sends text already rendered and bounded by a validated contract, to the configured group only. */
  sendText(text:string):Promise<DeliveryResult> {
    return sendWahaText({...this.config,chatId:this.config.groupChatId},text,this.http,this.endpoint);
  }
}
export interface TelegramConfig {token:string;chatId:string;}
export interface TelegramCallbackButton {text:string;callback_data:string;}
export type TelegramInteractiveResult = {accepted:true;messageId:string}|{accepted:false;safeToRetry:boolean;retryAfterSeconds?:number;rejected?:boolean};
export class TelegramAdapter implements ChannelAdapter {
  readonly id="telegram" as const;
  constructor(private readonly config:TelegramConfig,private readonly http:typeof fetch=fetch) {
    if(!/^\d{4,}:[a-zA-Z0-9_-]{15,}$/.test(config.token))throw new Error("TELEGRAM_TOKEN_INVALID");
    if(!/^-?\d{5,20}$/.test(config.chatId))throw new Error("TELEGRAM_CHAT_INVALID");
  }
  private requestMessage(text:string,buttons?:TelegramCallbackButton[][]):Promise<Response> {
    // Native workerd fetch must be detached from its receiver.
    const http=this.http;
    return http("https://api.telegram.org/bot"+this.config.token+"/sendMessage",{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({chat_id:this.config.chatId,text,disable_web_page_preview:true,
        ...(buttons?{reply_markup:{inline_keyboard:buttons}}:{})}),
      // Older workerd versions reject redirect:"error" before network I/O.
      // Manual mode never forwards the bot token or payload to a redirect target.
      signal:AbortSignal.timeout(10000),redirect:"manual"
    });
  }
  async send(message:SafeStaffMessage):Promise<DeliveryResult> {
    try {return result((await this.requestMessage(renderStaffMessage(message))).status);}
    catch {return networkError();}
  }
  /** Strict acknowledgement for durable interactive dispatch. No automatic network retries. */
  async sendInteractive(text:string,buttons?:TelegramCallbackButton[][]):Promise<TelegramInteractiveResult> {
    try {
      const response=await this.requestMessage(text,buttons);
      if(response.status>=300&&response.status<400)return {accepted:false,safeToRetry:false};
      const body=await response.json() as {ok?:boolean;error_code?:number;parameters?:{retry_after?:unknown};result?:{message_id?:number}};
      const id=body?.result?.message_id;
      if(response.ok&&body?.ok===true&&typeof id==="number"&&Number.isSafeInteger(id)&&id>0)
        return {accepted:true,messageId:String(id)};
      const safeToRetry=response.status===429&&body?.ok===false&&body?.error_code===429;
      const seconds=body?.parameters?.retry_after;
      const retryAfterSeconds=typeof seconds==='number'&&Number.isSafeInteger(seconds)&&seconds>0?Math.min(seconds,86400):undefined;
      // Explicit Telegram refusal (bad token, blocked bot, malformed text): certainly not delivered.
      const rejected=!safeToRetry&&response.status>=400&&response.status<500&&body?.ok===false&&body?.error_code===response.status;
      return {accepted:false,safeToRetry,...(safeToRetry&&retryAfterSeconds!==undefined?{retryAfterSeconds}:{}),...(rejected?{rejected}:{})};
    } catch {return {accepted:false,safeToRetry:false};}
  }
}
/** Implement against a persistent, atomic outbox; never an in-memory queue. */
export interface ClaimedDelivery {
  project:string;
  eventId:string;
  channel:ChannelAdapter["id"];
  attempt:number;
}
export interface DeliveryOutbox {
  claimNext(channel:ChannelAdapter["id"],max:number):Promise<ClaimedDelivery[]>;
  markAccepted(item:ClaimedDelivery):Promise<void>;
  markRejected(item:ClaimedDelivery,result:DeliveryResult):Promise<void>;
}

