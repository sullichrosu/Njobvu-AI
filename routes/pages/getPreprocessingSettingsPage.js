/**
 * Builds the page handler for a pipeline-editor settings page. The Pre-processing page
 * (training sidebar) and the Post-processing page (inference sidebar) differ only in the
 * view they render.
 */
function pipelineSettingsPage(view, activePage) {
    return async function (req, res) {
        var user = req.cookies.Username;
        var projects = await db.allAsync(
            "SELECT * FROM Access WHERE Username = '" + user + "'",
        );
        if (req.query.IDX == undefined) {
            return res.redirect("/home");
        }

        if (user == undefined) {
            return res.redirect("/");
        }

        var IDX = parseInt(req.query.IDX, 10);

        if (!Number.isInteger(IDX) || IDX < 0 || IDX >= projects.length) {
            return res.redirect("/home?error=project_not_found");
        }

        var PName = projects[IDX].PName;
        var admin = projects[IDX].Admin;

        try {
            res.render(view, {
                title: activePage,
                logged: req.query.logged,
                user: user,
                PName: PName,
                Admin: admin,
                IDX: IDX,
                activePage: activePage,
            });
        } catch (error) {
            global.logger.error(`Error rendering ${activePage}:`, error);
            res.status(500).send("Error loading page");
        }
    };
}

const getPreprocessingSettingsPage = pipelineSettingsPage("settings/preprocessingSettings", "preprocessingSettings");
getPreprocessingSettingsPage.pipelineSettingsPage = pipelineSettingsPage;

module.exports = getPreprocessingSettingsPage;
