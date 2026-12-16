import type {Factory} from './bind.ts';
import type {DrawLimits} from '../../runtime/budget.ts';
import {simplifyFacade} from './facade.ts';

const facade={objects:['buildings','skyline'],floorHeight:3.2,columnWidth:2.7,ground:3.9};

// Display data for the pinned entry. No guest code or asset is packaged.
const coast: Record<'quality' | 'performance',DrawLimits> = {
  quality:{detailPixels:12,instancePixels:16,reflectionHz:0,probeHz:0,localLights:1,particleLayers:1.5,
      omitDecorations:['roof plant','roof turbines','cords','alley fittings','gulls',
        'pennants','coast fittings','roof lights','steam','fires']},
  performance:{detailPixels:16,instancePixels:20,reflectionHz:0,probeHz:0,localLights:1,particleLayers:.9,
      omitDecorations:['roof plant','roof turbines','cords','alley fittings','gulls',
        'flags','pennants','coast fittings','facade trims','roof lights','steam','fires',
        'lamp beams','wall lanterns']}
};

const create: Factory = (boot,choice) => boot.adaptive && !['high','ultra','original'].includes(boot.preset) ? {
  drawLimits:{...coast[choice]},
  material:(local,object)=>simplifyFacade(local,object,facade),
} : {};
export default create;
