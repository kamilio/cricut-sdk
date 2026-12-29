export const apiMap = {
  source: "Unofficial API verified with owned projects and Design Space 10.16.114",
  baseUrl: "https://apis.cricut.com",
  operations: [
    { name: "listCanvases", method: "GET", path: "/canvas/v5/canvases" },
    { name: "getCanvas", method: "GET", path: "/canvas/v5/canvases/{canvasId}", response: "application/vnd.cricut.canvas-v5+protobuf" },
    { name: "createCanvas", method: "POST", path: "/canvas/v5/canvases?saveReason=MANUAL_SAVE", body: "application/vnd.cricut.canvas-v5+protobuf" },
    { name: "deleteCanvas", method: "DELETE", path: "/canvas/v5/canvases/{canvasId}" },
    { name: "updateCanvas", method: "PUT", path: "/canvas/v5/canvases/{canvasId}?saveReason=MANUAL_SAVE", body: "application/vnd.cricut.canvas-v5+protobuf" },
    { name: "setPreview", method: "PUT", path: "/canvas/v5/canvases/{canvasId}/preview", body: "image/png or image/jpeg" },
    { name: "uploadImage", method: "POST", path: "/imagegenerator/v3/uploads/images", body: "multipart/form-data; image=PNG", note: "Default alpha tracing preserves sticker outlines and holes" },
    { name: "removeImageFromLibrary", method: "GET", path: "/content/Images/removemy?imageId={imageId}", note: "Mutates the library despite using GET" },
    { name: "deleteImageFile", method: "DELETE", path: "/imageupload/v1/Images/user/{imageId}/{imageUuid}" },
    { name: "getImage", method: "GET", path: "/canvas/v5/images/{imageId}/{imageUuid}", response: "application/vnd.cricut.image-v5+protobuf" },
    { name: "getImageFill", method: "GET", path: "/canvas/v5/images/{imageId}/{imageUuid}/layerfillUrl/{fileName}", note: "Download returned Cricut CDN PNG without forwarding account credentials" },
    { name: "getProjectId", method: "GET", path: "/projects/Projects/canvasId/{legacyCanvasId}/projectId" },
    { name: "getProject", method: "GET", path: "/projects/Projects/{projectId}" },
    { name: "deleteProject", method: "DELETE", path: "/projects/Projects/{projectId}" }
  ]
};
