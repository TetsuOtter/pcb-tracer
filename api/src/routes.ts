import { board, boards } from './functions/boards';
import { changes, entities } from './functions/entities';
import { member, members } from './functions/members';
import { photoUrl, uploadUrl } from './functions/photos';
import { me, project, projects } from './functions/projects';
import type { RouteDef } from './lib/router';

export const routes: RouteDef[] = [me, projects, project, members, member, boards, board, entities, changes, uploadUrl, photoUrl];
