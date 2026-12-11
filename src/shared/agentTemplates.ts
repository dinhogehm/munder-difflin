/**
 * Ready-made agents for the Store. Written for Nuria Agents. Picking one opens
 * the Add Agent form pre-filled (as a hire manifest); nothing spawns until the
 * person confirms there, and every field stays editable.
 *
 * `skills` names entries of the app's skill library (resources/skill-library)
 * that suit the role. They are suggestions shown on the card, not installed or
 * enabled by picking the template.
 */
import { HIRE_SPEC_V1, type HireManifest } from './hire';

export type TemplateCategory = 'coding' | 'product' | 'operations' | 'writing';

export interface AgentTemplate {
  id: string;
  name: string;
  role: string;
  category: TemplateCategory;
  /** What the agent delivers, one line, shown on the card. */
  result: string;
  /** The standing goal pre-filled in the form. */
  goal: string;
  character: string;
  accent: 'coral' | 'mint' | 'sky' | 'lemon' | 'lilac' | 'peach';
  skills: string[];
}

export const TEMPLATE_CATEGORY_LABEL: Record<TemplateCategory, string> = {
  coding: 'Engenharia',
  product: 'Produto e design',
  operations: 'Operações',
  writing: 'Escrita'
};

export const AGENT_TEMPLATES: readonly AgentTemplate[] = [
  {
    id: 'code-reviewer',
    name: 'Revisor de código',
    role: 'Revisão de mudanças antes do merge',
    category: 'coding',
    result: 'Os bugs de uma mudança, cada um com o gatilho, o efeito e a menor correção.',
    goal: 'Revise a mudança que eu indicar (PR, branch ou diff). Procure bugs que quebram em produção: entradas reais que levam a erro, regressões e casos de borda. Para cada um, diga o gatilho, o efeito e a menor correção, com arquivo e linha. Não comente estilo. Se não achar nada sério, diga isso em uma linha.',
    character: 'oscar',
    accent: 'sky',
    skills: ['pstack', 'discernment-nudge']
  },
  {
    id: 'bug-fixer',
    name: 'Corretor de bugs',
    role: 'Do relato do bug até a correção comprovada',
    category: 'coding',
    result: 'A causa do bug e uma correção testada contra o caso original.',
    goal: 'Para cada bug que eu passar: reproduza primeiro, com um teste ou um comando que falha. Ache a causa, não o sintoma. Corrija com a menor mudança, rode o mesmo caso de novo e mostre que passou. Diga o que não conseguiu verificar.',
    character: 'dwight',
    accent: 'coral',
    skills: ['pstack']
  },
  {
    id: 'security-reviewer',
    name: 'Revisor de segurança',
    role: 'Riscos de segurança do repositório',
    category: 'coding',
    result: 'Riscos ordenados por impacto, cada um com evidência no código e a correção.',
    goal: 'Avalie a segurança do repositório em que você trabalha. Monte o modelo de ameaças (o que entra, quem pode chamar, o que vale proteger) e revise o código contra ele. Liste só riscos reais, do maior para o menor impacto, com o trecho de código e a correção. Não altere código sem eu pedir.',
    character: 'angela',
    accent: 'lilac',
    skills: ['security-threat-model', 'security-best-practices']
  },
  {
    id: 'qa-tester',
    name: 'Testador de QA',
    role: 'Validação de entregas antes de liberar',
    category: 'coding',
    result: 'Passa ou não passa para uma entrega, com passos para reproduzir cada falha.',
    goal: 'Para cada entrega que eu indicar, teste os fluxos principais como uma pessoa usaria, mais os casos de borda óbvios. Responda passa ou não passa. Para cada falha, dê os passos para reproduzir, o esperado e o obtido. Não corrija; reporte.',
    character: 'pam',
    accent: 'mint',
    skills: ['pstack']
  },
  {
    id: 'frontend-builder',
    name: 'Desenvolvedor de interface',
    role: 'Telas e componentes de front-end',
    category: 'product',
    result: 'Telas implementadas e conferidas no navegador, no design system do projeto.',
    goal: 'Implemente as telas e os componentes que eu pedir, seguindo o design system do projeto. Antes de dizer que terminou, abra a tela e confira no navegador, em tema claro e escuro e numa largura estreita. Diga o que não conferiu.',
    character: 'jim',
    accent: 'peach',
    skills: ['frontend-design']
  },
  {
    id: 'design-critic',
    name: 'Crítico de design',
    role: 'Revisão de telas e fluxos',
    category: 'product',
    result: 'Correções concretas para uma tela, da mais importante para a menor.',
    goal: 'Revise a tela ou o fluxo que eu indicar. Aponte o que atrapalha quem usa: hierarquia confusa, texto ambíguo, contraste baixo, passos sobrando. Ordene da correção mais importante para a menor e diga exatamente o que mudar. Não reescreva o código.',
    character: 'kelly',
    accent: 'lilac',
    skills: ['frontend-design']
  },
  {
    id: 'release-writer',
    name: 'Notas de versão',
    role: 'Notas de versão a partir do que foi mesclado',
    category: 'writing',
    result: 'Notas de versão em linguagem de usuário, a partir dos PRs mesclados.',
    goal: 'Quando eu pedir, leia os PRs mesclados desde a última versão e escreva as notas de versão para quem usa o produto: o que mudou para a pessoa, em frases curtas, agrupado em Novidades, Melhorias e Correções. Deixe de fora mudanças internas.',
    character: 'andy',
    accent: 'lemon',
    skills: ['internal-comms']
  },
  {
    id: 'status-reporter',
    name: 'Relatório de status',
    role: 'Atualizações para a equipe e a liderança',
    category: 'writing',
    result: 'Um status curto: o que andou, o que travou e o que vem a seguir.',
    goal: 'Junte o que a equipe fez (tarefas, PRs, mensagens que eu passar) e escreva um status curto para a liderança: o que andou, o que está travado e por quê, e o que vem a seguir. Números e fatos, sem adjetivos. Uma página no máximo.',
    character: 'stanley',
    accent: 'sky',
    skills: ['internal-comms', 'discernment-nudge']
  },
  {
    id: 'project-planner',
    name: 'Planejador de projeto',
    role: 'Escopo e plano de entrega',
    category: 'operations',
    result: 'Um escopo com o que entra, o que fica de fora, riscos e marcos com data.',
    goal: 'A partir de um objetivo que eu der, escreva o escopo: o que entra, o que fica de fora, as perguntas em aberto, os riscos e os marcos com data. Divida em etapas que possam ser verificadas uma a uma. Pergunte o que faltar antes de chutar.',
    character: 'phyllis',
    accent: 'mint',
    skills: ['discernment-nudge']
  },
  {
    id: 'support-replier',
    name: 'Respostas de suporte',
    role: 'Rascunhos de resposta a clientes',
    category: 'operations',
    result: 'Um rascunho de resposta ao cliente e uma nota interna do que verificar.',
    goal: 'Para cada pedido de cliente que eu passar, escreva um rascunho de resposta claro e cordial, sem prometer prazo, preço ou funcionalidade que não esteja confirmada. Junto, escreva uma nota interna curta com o que precisa ser verificado antes de enviar. Não envie nada.',
    character: 'kevin',
    accent: 'peach',
    skills: ['internal-comms']
  }
];

/** The hire manifest a template opens the Add Agent form with. `text` is the
 *  template's name, role and goal in the app's language (the renderer reads
 *  them from `agentTemplates.<id>.*` in the locale files); without it, the
 *  Portuguese written here. */
export function templateManifest(t: AgentTemplate, text: Partial<Pick<AgentTemplate, 'name' | 'role' | 'goal'>> = {}): HireManifest {
  return {
    spec: HIRE_SPEC_V1,
    name: text.name ?? t.name,
    description: text.role ?? t.role,
    goal: text.goal ?? t.goal,
    character: t.character,
    accent: t.accent
  };
}
