'use strict';

function createStaticService(deps) {
  const {
    fs,
    defaultTimelapseVideoPath,
    findLatestGeneratedTimelapseVideo,
    getRenderState
  } = deps;

  function timelapseVideoPath(terrariumId) {
    const latestVideo = findLatestGeneratedTimelapseVideo(terrariumId);
    const videoPath = latestVideo?.outputPath || getRenderState(terrariumId).outputPath || defaultTimelapseVideoPath;
    return fs.existsSync(videoPath) ? videoPath : null;
  }

  return { timelapseVideoPath };
}

module.exports = { createStaticService };
