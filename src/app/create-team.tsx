import { useEffect, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, Card, Field, styles, Text } from '../components/ui';
import { createTeam, getSignupPolicy, type SignupPolicy } from '../lib/api';
import { useAuth } from '../lib/auth';
import { colors, fs } from '../lib/theme';

/** First sign-in of a new Team Leader: name the team (guarded by signup_policy). */
export default function CreateTeam() {
  const { reloadProfile, signOut, plan } = useAuth();
  const [policy, setPolicy] = useState<SignupPolicy | null>(null);
  const [teamName, setTeamName] = useState('');
  const [name, setName] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    getSignupPolicy()
      .then((p) => {
        if (active) setPolicy(p);
      })
      .catch(() => {
        if (active) setPolicy('closed');
      });
    return () => {
      active = false;
    };
  }, []);

  async function create() {
    setBusy(true);
    try {
      await createTeam(teamName, name, inviteCode);
      await reloadProfile();
    } catch (e) {
      Alert.alert('Could not create team', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const bypass = plan.developer;
  const isClosed = policy === 'closed' && !bypass;
  const needsCode = policy === 'invite' && !bypass;
  const ready = !!teamName.trim() && (!needsCode || inviteCode.trim().length >= 4);

  return (
    <SafeAreaView style={styles.screen}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={[
            styles.pad,
            { flexGrow: 1, justifyContent: 'center', gap: 16, maxWidth: 460, width: '100%', alignSelf: 'center' },
          ]}
          keyboardShouldPersistTaps="handled"
        >
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: fs(26), fontWeight: '800', color: colors.text }}>Create your team</Text>
            <Text style={styles.muted}>
              You will be the Team Leader. Warehouse (WRH) is added for you; you can add more locations later.
            </Text>
          </View>

          {isClosed ? (
            <Card style={{ gap: 10 }}>
              <Text style={styles.title}>New Teams Disabled</Text>
              <Text style={{ color: colors.text }}>
                This workplace instance already has an active company team and blocks external team registration. Sign
                in with a member UserID created by your Team Leader instead.
              </Text>
              <Button title="Sign out" variant="outline" color={colors.out} onPress={signOut} />
            </Card>
          ) : (
            <>
              <Field
                label="Team / business name"
                value={teamName}
                onChangeText={setTeamName}
                placeholder="e.g. PT Maju Jaya"
              />
              <Field label="Your name" value={name} onChangeText={setName} placeholder="e.g. Andi" />
              {needsCode && (
                <Field
                  label="Company Setup Invite Code"
                  value={inviteCode}
                  onChangeText={setInviteCode}
                  autoCapitalize="characters"
                  placeholder="Enter invite code"
                />
              )}
              <Button title="Create team" onPress={create} loading={busy} disabled={!ready} />
              <Button title="Sign out" variant="outline" color={colors.out} onPress={signOut} />
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
