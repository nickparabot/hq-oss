/**
 * QuestionCard (README §5.6, slice D3c): the agent's clarify question, inline in the chat, in the
 * same flat surface card as Home's Needs you (DecisionCard).
 *
 *   (face) Question · agentbox
 *   Which branch should I deploy?            <- the first question
 *   2 more questions                          <- multi-question clarify only
 *   [ Other options ]  [ main (Recommended) ] <- recommended on the right, the thumb's side
 *
 * The rules are RequestCard's for a T0 card (AC-19, AC-22), unchanged: one tap answers only a
 * single, single-choice question with its recommended option; anything else goes to the decision
 * screen ("Other options" / "Answer"). Superseded cards show why and offer nothing. The card
 * renders only on a FLAG_SECURE window (SecureSurface, AC-82 / R-SCR-1); while the window is not
 * secure yet nothing renders, and a failure shows the same notice as every secure surface.
 */
import { StyleSheet, Text, View } from 'react-native'

import { answerable, type HeldRequest } from '../chat/requests'
import { SOURCE_LABEL } from '../decisions/inbox'
import { DecisionAction, DecisionActions, DecisionCard } from './decision-card'
import { cardQuestion, type CardActions, StateLine } from './decision'
import { SecureSurface } from './secure-surface'
import { useThemedStyles, type Theme } from './theme'

/** Only T0 clarify requests are question cards; everything else stays a RequestCard. */
export function isQuestion(req: HeldRequest): boolean {
  return req.kind === 'clarify' && req.tier === 'T0'
}

export function QuestionCard({ req, actions, profile, backendLabel, readOnlyText }: { req: HeldRequest; actions: CardActions; profile?: string; backendLabel?: string; readOnlyText?: string }) {
  return (
    <SecureSurface pending={null} compact>
      <QuestionBody req={req} actions={actions} profile={profile} backendLabel={backendLabel} readOnlyText={readOnlyText} />
    </SecureSurface>
  )
}

function QuestionBody({ req, actions, profile, backendLabel, readOnlyText }: { req: HeldRequest; actions: CardActions; profile?: string; backendLabel?: string; readOnlyText?: string }) {
  const s = useThemedStyles(styles)
  const live = answerable(req)
  const q = req.clarify?.questions ?? []
  const quick = q.length === 1 && !q[0].multi && q[0].choices.length > 0 ? q[0].choices[0] : null
  const more = q.length > 1 ? `${q.length - 1} more ${q.length === 2 ? 'question' : 'questions'}` : undefined
  return (
    <View style={s.wrap} accessibilityRole="alert" testID="question-card">
      <DecisionCard profile={profile} source={backendLabel ? `${SOURCE_LABEL[req.kind]} · ${backendLabel}` : SOURCE_LABEL[req.kind]} title={cardQuestion(req)} meta={more} age="">
        <StateLine req={req} />
        {readOnlyText ? (
          <Text style={s.readOnly} testID="decides-this">
            {readOnlyText}
          </Text>
        ) : req.state === 'superseded' ? null : (
          <DecisionActions>
            {quick ? (
              <>
                <DecisionAction label="Other options" disabled={!live} onPress={() => actions.onReview(req)} />
                <DecisionAction label={quick} primary disabled={!live} onPress={() => actions.onQuick(req, quick)} hint="Recommended" />
              </>
            ) : (
              <DecisionAction label="Answer" primary disabled={!live} onPress={() => actions.onReview(req)} />
            )}
          </DecisionActions>
        )}
      </DecisionCard>
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    wrap: { marginHorizontal: t.space.sm, marginBottom: t.space.xs },
    readOnly: { ...t.type.callout, color: t.colors.ink2 }
  })
