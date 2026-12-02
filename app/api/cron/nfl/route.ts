import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getNFLProvider } from '@/lib/sports/provider';
import { syncNFLWeek, syncAndGradeNFLWeek } from '@/lib/sports/nfl-operations';

export const maxDuration=60;

export async function GET(request:Request){
  const secret=process.env.CRON_SECRET;
  if(!secret||request.headers.get('authorization')!==`Bearer ${secret}`)return NextResponse.json({error:'Unauthorized'},{status:401});
  try{
    const admin=createAdminClient();
    const now=new Date();
    const from=new Date(now.getTime()-10*24*60*60*1000).toISOString();
    const to=new Date(now.getTime()+8*24*60*60*1000).toISOString();
    const {data,error}=await admin.from('games').select('season,week,raw').eq('sport','NFL').gte('kickoff_at',from).lte('kickoff_at',to);
    if(error)throw error;
    const weeks=[...new Map((data||[]).map(row=>[`${row.season}-${row.week}-${row.raw?.seasonType||'REG'}`,{season:row.season,week:row.week,seasonType:row.raw?.seasonType==='POST'?'POST' as const:'REG' as const}])).values()];
    const results=[];const failures=[];
    for(const row of weeks){
      try{
        results.push(await syncAndGradeNFLWeek(Number(row.season),Number(row.week),row.seasonType,undefined,undefined,{trigger:'cron',recordRun:true}));
      }catch(error){
        const failure={season:row.season,week:row.week,error:error instanceof Error?error.message:'NFL automation failed'};
        failures.push(failure);
        console.error('[cron/nfl] week failed',failure);
      }
    }
    const {data:pools,error:poolError}=await admin.from('pools').select('season').eq('sport','NFL').eq('pool_type','PLAYOFF_FANTASY').eq('is_active',true);
    if(poolError)throw poolError;
    // The NFL season is named for the year it starts, including January playoffs.
    const season=now.getUTCFullYear()-(now.getUTCMonth()<2?1:0);
    const discovery:{round:number;synced?:number;status?:string}[]=[];
    let rosterSynced=0;
    if(now.getUTCMonth()<2&&pools?.some(pool=>Number(pool.season)===season)){
      const existingPostWeeks=new Set(weeks.filter(row=>Number(row.season)===season&&row.seasonType==='POST').map(row=>Number(row.week)));
      await Promise.all([1,2,3,4].filter(round=>!existingPostWeeks.has(round)).map(async round=>{
        try{
          const result=await syncNFLWeek(season,round,'POST');
          discovery.push({round,synced:result.synced});
        }catch(error){
          const message=error instanceof Error?error.message:String(error);
          if(message.startsWith('ESPN returned no NFL games'))discovery.push({round,status:'awaiting schedule'});
          else{
            failures.push({season,week:round,error:message});
            console.error('[cron/nfl] playoff discovery failed',{season,round,message});
          }
        }
      }));
      try{
        const provider=getNFLProvider();
        if(provider.name!=='sportsdataio')throw new Error('A SportsDataIO roster feed must be configured for automatic roster refresh.');
        const players=await provider.players();
        const rows=players.filter(p=>p.athleteId!=='undefined'&&p.athleteId!=='null').map(p=>({provider_athlete_id:p.athleteId,sport:'NFL',name:p.fullName,team_code:p.teamCode,position:p.position,active:p.active}));
        if(!rows.length)throw new Error('The roster feed returned no players.');
        const {error:rosterError}=await admin.from('athletes').upsert(rows,{onConflict:'provider_athlete_id'});
        if(rosterError)throw rosterError;
        rosterSynced=rows.length;
      }catch(error){
        const message=error instanceof Error?error.message:String(error);
        failures.push({season,week:0,error:message});
        console.error('[cron/nfl] playoff roster refresh failed',{season,message});
      }
      return NextResponse.json({ranAt:now.toISOString(),ok:failures.length===0,results,failures,discovery,rosterSynced},{status:failures.length?503:200});
    }
    if(!weeks.length)return NextResponse.json({error:'No NFL weeks were found in the scoring window.'},{status:503});
    return NextResponse.json({ranAt:now.toISOString(),ok:failures.length===0,results,failures},{status:results.length?200:503});
  }catch(error){return NextResponse.json({error:error instanceof Error?error.message:'NFL automation failed'},{status:500});}
}
