import { withApiTiming } from "@/rebuild/server/performance";
import { productResponse,jsonBody } from "@/rebuild/data/http";
import { getHistory,recordHistory,recordHistoryBatch } from "@/rebuild/data/history";
export async function GET(request:Request){
  return withApiTiming("/api/v2/history", request, async () => {return productResponse(request,a=>getHistory(a.id,new URL(request.url)));
  });
}
export async function POST(request:Request){
  return withApiTiming("/api/v2/history", request, async () => {return productResponse(request,async a=>{
    const body=await jsonBody(request);
    return "chunks" in body?recordHistoryBatch(a.id,body.chunks):recordHistory(a.id,body);
  });
  });
}
