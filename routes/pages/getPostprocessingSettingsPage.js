const { pipelineSettingsPage } = require("./getPreprocessingSettingsPage");

// Inference sidebar: edit the project's post-processing pipelines (same editor as
// Pre-processing, filtered to kind "post"); runs are started from the inference page.
module.exports = pipelineSettingsPage("settings/postprocessingSettings", "postprocessingSettings");
