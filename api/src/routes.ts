import { board, boards } from './functions/boards';
import { changes, entities } from './functions/entities';
import { member, members } from './functions/members';
import { photoUrl, uploadUrl } from './functions/photos';
import { me, project, projects } from './functions/projects';
import { token, tokens } from './functions/tokens';
import { cliApprove, cliDeny, cliPoll, cliRequest, cliStart } from './functions/cli';
import type { RouteDef } from './lib/router';

export const routes: RouteDef[] = [me, projects, project, members, member, boards, board, entities, changes, uploadUrl, photoUrl, tokens, token, cliStart, cliPoll, cliRequest, cliApprove, cliDeny];
