// Moving between a chat's branches. Pi keeps every version of a chat in one session (a tree) and its RPC can read it, but
// only an extension can move in it or name a branch. Texture's backend (branches.cjs) runs this command, never you; its
// answer goes back as a status, which the backend takes out before any client sees it.
export default function (pi) {
  pi.registerCommand('texture-branch', {
    description: 'Used by Texture',
    handler: async (args, ctx) => {
      let request = {}, answer;
      try {
        request = JSON.parse(args);
        if (request.name !== undefined) {
          pi.setLabel(request.id, request.name || undefined);
          answer = {};
        } else {
          const { cancelled } = await ctx.navigateTree(request.id, { summarize: !!request.summarize });
          answer = { cancelled };
        }
      } catch (error) { answer = { error: error?.message ?? String(error) }; }
      ctx.ui.setStatus('texture-branch', JSON.stringify({ ...answer, ask: request.ask }));
    },
  });
}
