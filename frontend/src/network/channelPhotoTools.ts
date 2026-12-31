import {base64} from "./shared.ts";
import {uploadSize} from "./channelTools.ts";
import type {Upload} from "./types.ts";

export const photoModes = {
  preview: {label:"Preview", edge:224, bytes:4096},
  hf: {label:"HF photo", edge:640, bytes:24576},
  original: {label:"Original", edge:8192, bytes:1048576},
};
export type PhotoMode = keyof typeof photoModes;
type PhotoType = "image/jpeg" | "image/png";

export function photoRoom(files: Upload[]) {
  return files.length >= 4 ? 0 : Math.max(0,1048576-files.reduce((sum,f)=>sum+uploadSize(f.data),0));
}

export const photoName = (name: string) => /\.(?:jpe?g|png)$/i.test(name);
export function photoCopy(name: string) {
  return /\.preview\.jpg$/i.test(name) ? "Preview" : /\.hf\.jpg$/i.test(name) ? "HF photo" : "";
}

function outputName(name:string, type: PhotoType, mode:PhotoMode) {
  const ext = type==="image/png" ? ".png" : ".jpg";
  const suffix = mode==="original" ? ext : "."+mode+".jpg";
  const stem = name.replace(/\.[^.]*$/,"").replace(/[^\p{L}\p{N} _-]/gu,"_").trim();
  // Keep the significant suffix visible even for long non-ASCII filenames.
  return (Array.from(stem).slice(0,27).join("") || "photo")+suffix;
}

function checkSize(width:number,height:number) {
  if (!width || !height || Math.max(width,height)>8192 || width*height>24000000)
    throw Error("Choose a photo up to 24 megapixels and 8,192 px per side.");
}

function unsupported(): never {
  throw Error("Use a still JPEG or PNG photo.");
}

// Determine format and allocation bounds from actual file headers before
// handing bytes to the browser decoder. Never use an attachment URL as src.
export function imageHeader(buffer:ArrayBuffer) {
  const data = new DataView(buffer);
  const end = data.byteLength;
  if (end<24) return unsupported();
  if (data.getUint32(0)===0x89504e47 && data.getUint32(4)===0x0d0a1a0a &&
      data.getUint32(8)===13 && data.getUint32(12)===0x49484452) {
    const width=data.getUint32(16), height=data.getUint32(20);
    checkSize(width,height);
    for (let pos=33;pos+12<=end;) {
      const length=data.getUint32(pos), tag=data.getUint32(pos+4);
      if (pos+12+length>end || tag===0x6163544c) return unsupported(); // acTL (animated PNG)
      if (tag===0x49444154) return {type:"image/png" as const,width,height}; // IDAT
      pos+=12+length;
    }
  }
  if (data.getUint16(0)===0xffd8) {
    for (let pos=2;pos+4<=end;) {
      if (data.getUint8(pos++)!==0xff) return unsupported();
      while (pos<end && data.getUint8(pos)===0xff) pos++;
      if (pos+3>end) return unsupported();
      const marker=data.getUint8(pos++), length=data.getUint16(pos);
      if (length<2 || pos+length>end) return unsupported();
      if (marker>=0xc0 && marker<=0xc2 && length>=8) {
        const width=data.getUint16(pos+5), height=data.getUint16(pos+3);
        checkSize(width,height);
        return {type:"image/jpeg" as const,width,height};
      }
      if (marker!==0xfe && marker!==0xdb && marker!==0xc4 && marker!==0xdd &&
          (marker<0xe0 || marker>0xef)) return unsupported();
      pos+=length;
    }
  }
  return unsupported();
}

export async function decodePhoto(file:Blob, signal:AbortSignal) {
  if (file.size>24*1048576) throw Error("Choose a JPEG or PNG file up to 24 MiB.");
  const header=imageHeader(await file.arrayBuffer());
  signal.throwIfAborted();
  const blob=file.slice(0,file.size,header.type);
  const image=await createImageBitmap(blob).catch(()=>{throw Error("Could not decode this photo.");});
  try {
    signal.throwIfAborted();
    checkSize(image.width,image.height);
    // Native decoding may swap dimensions to honor camera orientation.
    if ((image.width!==header.width || image.height!==header.height) &&
        (image.height!==header.width || image.width!==header.height)) return unsupported();
    return {image,blob,type:header.type};
  } catch(error) { image.close(); throw error; }
}

export function fitSize(w:number,h:number,edge:number) {
  const scale=Math.min(1,edge/Math.max(w,h));
  return {width:Math.max(1,Math.round(w*scale)),height:Math.max(1,Math.round(h*scale))};
}

export function paintPhoto(canvas:HTMLCanvasElement,image:ImageBitmap,edge:number,flatten=false) {
  const {width,height}=fitSize(image.width,image.height,edge);
  canvas.width=width;
  canvas.height=height;
  const ctx=canvas.getContext("2d");
  if (!ctx) throw Error("Canvas preview unavailable.");
  if (flatten) {
    ctx.fillStyle="white";
    ctx.fillRect(0,0,width,height);
  }
  ctx.imageSmoothingQuality="high";
  ctx.drawImage(image,0,0,width,height);
}

function encode(canvas:HTMLCanvasElement,quality:number) {
  return new Promise<Blob>((resolve,reject)=>canvas.toBlob(
    blob=>blob?.type==="image/jpeg" && blob.size ? resolve(blob) : reject(Error("JPEG encoder unavailable.")),
    "image/jpeg",quality));
}

export async function preparePhoto(file:File,mode:PhotoMode,remaining:number,signal:AbortSignal) {
  const budget=Math.min(remaining,photoModes[mode].bytes);
  if (budget<=0 || mode==="original" && file.size>budget) throw Error("This photo exceeds the remaining attachment space.");
  const canvas=document.createElement("canvas");
  const {image,blob,type}=await decodePhoto(file,signal);
  async function result(output:Blob,width:number,height:number) {
    const bytes=new Uint8Array(await output.arrayBuffer());
    signal.throwIfAborted();
    const upload={name:outputName(file.name,type,mode),data:base64(bytes)};
    return {output,width,height,upload};
  }
  try {
    if (mode==="original") return result(blob,image.width,image.height);
    let edge=Math.min(photoModes[mode].edge,Math.max(image.width,image.height));
    for (;;) {
      signal.throwIfAborted();
      paintPhoto(canvas,image,edge,true);
      // Reduce quality first, then reduce resolution for busy subjects.
      for (const quality of [.79,.57,.39]) {
        const jpeg=await encode(canvas,quality);
        signal.throwIfAborted();
        if (jpeg.size<=budget) return result(jpeg,canvas.width,canvas.height);
      }
      if (edge<=32) throw Error("Too little space left. Remove a file and try again.");
      edge=Math.max(32,Math.floor(edge*.75));
    }
  } finally {
    image.close();
    canvas.width=canvas.height=0;
  }
}

export async function storedPhoto(url:string,size:number,signal:AbortSignal) {
  if (!url.startsWith("/api/network/attachment?") || !Number.isInteger(size) || size<=0 || size>1048576)
    throw Error("Unknown photo attachment.");
  const response = await fetch(url,{mode:"same-origin",cache:"no-store",redirect:"error",signal,
    headers:{"X-Signal-Lab":"network"}});
  if (!response.ok) throw Error("Could not read this attachment.");
  const blob=await response.blob();
  if (blob.size!==size) throw Error("Attachment size changed. Try again.");
  return blob;
}
