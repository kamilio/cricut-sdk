export const apiMap = {
  source: "Design Space 9.83.76; unofficial API verified with an owned project",
  baseUrl: "https://apis.cricut.com",
  operations: [
    { name: "listCanvases", method: "GET", path: "/canvas/v5/canvases" },
    { name: "getCanvas", method: "GET", path: "/canvas/v5/canvases/{canvasId}", response: "application/vnd.cricut.canvas-v5+protobuf" },
    { name: "createCanvas", method: "POST", path: "/canvas/v5/canvases?saveReason=MANUAL_SAVE", body: "application/vnd.cricut.canvas-v5+protobuf" },
    { name: "updateCanvas", method: "PUT", path: "/canvas/v5/canvases/{canvasId}?saveReason=MANUAL_SAVE", body: "application/vnd.cricut.canvas-v5+protobuf" },
    { name: "setPreview", method: "PUT", path: "/canvas/v5/canvases/{canvasId}/preview", body: "image/png or image/jpeg" },
    { name: "uploadImage", method: "POST", path: "/imagegenerator/v3/uploads/images?trace_option=print", body: "multipart/form-data; image=PNG" },
    { name: "getImage", method: "GET", path: "/canvas/v5/images/{imageId}/{imageUuid}", response: "application/vnd.cricut.image-v5+protobuf" },
    { name: "getProjectId", method: "GET", path: "/projects/Projects/canvasId/{legacyCanvasId}/projectId" },
    { name: "getProject", method: "GET", path: "/projects/Projects/{projectId}" }
  ]
};
