// Stage layout for the Onboarding 2.0 story: the size classes that change panel heights, and how far the street art
// extends (the guided camera, guidedCamera.ts, never shows past it).
import { SCENE_HEIGHT } from './sceneGeometry';

/** Bottom of the street art in scene units: the 600 px frame plus the 300 px foreground extension (env-fore.svg). */
export const ART_BOTTOM = SCENE_HEIGHT + 300;

export type BaseLayout = { width: number; height: number; land: boolean; short: boolean; tiny: boolean };

/** Classes that depend only on the stage size; they change panel heights, so they are applied before measuring. */
export function baseLayout(width: number, height: number): BaseLayout {
  const land = width > height;
  return { width, height, land, short: !land && height < 740, tiny: !land && height < 620 };
}
