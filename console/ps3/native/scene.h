// scene.h: a forward renderer for one packed scene. The app describes a frame
// with typed arrays on these channels; scene.c knows meshes, lights and
// passes, never what they stand for.
#ifndef THREERT_SCENE_H
#define THREERT_SCENE_H
#include <stdbool.h>
#include <stddef.h>

enum {
  // Once, at start: "name\0name:rows\0...", the parameters SCENE_PARAMS writes.
  SCENE_NAMES = 0,
  // scene_view, one record.
  SCENE_VIEW = 1,
  // Four floats for every row of every name.
  SCENE_PARAMS = 2,
  // scene_light records: local lights, in the order the pack numbered them.
  SCENE_LIGHTS = 3,
  // scene_node records.
  SCENE_NODES = 4,
  // scene_quad records over the finished picture, in a 1280 by 720 space.
  SCENE_QUADS = 5,
  // Model names once, in the order nodes refer to them: "name\0name\0...".
  SCENE_MODELS = 6,
  // scene_pose records, before the nodes that use them.
  SCENE_POSES = 7,
  // scene_baked, one record: what the baked light of rays.pak comes to now.
  SCENE_BAKED = 8,
};
// What the app can read back.
enum {
  // The last picture before the quads as 32 by 18 cells of A, R, G, B bytes:
  // enough to set the exposure by. Two frames old.
  SCENE_GLANCE = 0,
};
#define GLANCE_W 32
#define GLANCE_H 18
typedef struct scene_view {
  float right[3], up[3], forward[3], eye[3];
  float fov, near, far, detail;         // degrees; metres; 1 is the packed detail
  float sun[3], shadows;                // towards the sun; 0 turns its maps off
  float shadow_near, shadow_far, shadow_depth, prepass;
  float plane[4];                       // reflects what lies above n.p + d = 0
  float world, mirror, bloom;           // draw model 0; draw the mirror; run the bloom chain
  // Milliseconds of the RSX a picture may take. Its resolution follows, from
  // 1440 by 810 down to six tenths of that, and it stays on for as many whole
  // refreshes. 0 for neither.
  float budget;
} scene_view;
typedef struct scene_light { float at[3], radius, color[3], pad; } scene_light;
typedef struct scene_node {
  float model, pose, flags, pad;        // flags: 1 hides it from the camera, 2 from the mirror, 4 casts none
  float matrix[3][4];
  float value[4][4];                    // the material's to interpret
} scene_node;
// The colours of what rays hit. Exposure is apart from the rest: it changes from
// frame to frame, and the light is added up again only when it does.
typedef struct scene_baked {
  float light[8][4];                    // what a full channel gives; the first to what faces up, then down
  float glare[4];                       // what the sun gives a surface square to it
  float haze[4];                        // colour of the far; log2 of what comes through a square metre
  float exposure, pad[3];
} scene_baked;
// What a model with bones looks like: frames of its own, by weight.
typedef struct scene_pose { float frame[4], weight[4]; } scene_pose;
typedef struct scene_quad { float x, y, w, h, u0, v0, u1, v1, rgba[4]; } scene_quad;

bool scene_open(const char *root);
void scene_submit(int channel, const void *data, size_t bytes, int count);
void scene_draw(void);
size_t scene_glance(void *into, size_t bytes);
void scene_reload(void);                 // reads the shader files again
const char *scene_status(void);
#endif
