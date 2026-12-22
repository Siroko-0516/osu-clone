// Copyright (c) ppy Pty Ltd <contact@ppy.sh>. Licensed under the MIT Licence.
// See the LICENCE file in the repository root for full licence text.

using osu.Framework.Allocation;
using osu.Framework.Audio.Track;
using osu.Framework.Audio;
using osu.Framework.Timing;
using osu.Game.Beatmaps.ControlPoints;
using osu.Framework.Bindables;
using osu.Framework.Graphics;
using osu.Framework.Graphics.Containers;
using osu.Game.Beatmaps;
using osu.Game.Rulesets;
using osu.Game.Rulesets.Scoring;
using osu.Game.Rulesets.Mods;
using osu.Game.Rulesets.UI;
using osu.Game.Rulesets.UI.Scrolling;
using osu.Game.Screens.Play;
using osu.Game.Skinning;

namespace osu.Web;

/// <summary>
/// Owns one browser gameplay attempt and supplies the same core dependency
/// boundary that the desktop Player normally provides.
/// </summary>
public sealed partial class BrowserGameplaySession : CompositeDrawable, IBeatSyncProvider
{
    public IBeatmap Beatmap { get; }
    public DrawableRuleset DrawableRuleset { get; }
    public GameplayClockContainer Clock { get; }
    public Track Track { get; }
    public ScoreProcessor ScoreProcessor { get; }
    public HealthProcessor HealthProcessor { get; }
    public GameplayState GameplayState { get; }

    // MasterGameplayClockContainer.findEarliestStartTime for the audio and
    // beatmap timeline. The browser has no storyboard track yet.
    public double StartTime => Math.Min(Math.Min(0, DrawableRuleset.GameplayStartTime),
        Beatmap.AudioLeadIn > 0 ? Beatmap.HitObjects[0].StartTime - Beatmap.AudioLeadIn : 0);
    public double SkipTarget => DrawableRuleset.GameplayStartTime - MasterGameplayClockContainer.MINIMUM_SKIP_TIME;
    public bool CanSkip => IsReady && !Clock.IsPaused.Value && Clock.CurrentTime < SkipTarget;

    public void SkipIntro()
    {
        if (!CanSkip) return;
        double target = StartTime < -10000 && Clock.CurrentTime < 0 && SkipTarget > 6000 ? 0 : SkipTarget;
        Clock.Seek(target);
    }

    public bool IsClosed => IsDisposed;

    ControlPointInfo IBeatSyncProvider.ControlPoints => Beatmap.ControlPointInfo;
    IClock IBeatSyncProvider.Clock => Clock;
    public ChannelAmplitudes CurrentAmplitudes => Track.CurrentAmplitudes;

    public bool IsReady => DrawableRuleset.IsLoaded && DrawableRuleset.Playfield.IsLoaded;

    public BrowserGameplaySession(IBeatmap beatmap, Ruleset ruleset, Track track, ISkin rulesetSkin, IReadOnlyList<Mod> mods)
    {
        ArgumentNullException.ThrowIfNull(beatmap);
        ArgumentNullException.ThrowIfNull(ruleset);
        ArgumentNullException.ThrowIfNull(track);
        ArgumentNullException.ThrowIfNull(rulesetSkin);

        if (beatmap.HitObjects.Count == 0)
            throw new InvalidDataException("The selected difficulty contains no playable objects.");

        RelativeSizeAxes = Axes.Both;
        Beatmap = beatmap;
        Track = track;

        ScoreProcessor = ruleset.CreateScoreProcessor();
        ScoreProcessor.Mods.Value = mods;
        ScoreProcessor.ApplyBeatmap(beatmap);

        HealthProcessor = ruleset.CreateHealthProcessor(beatmap.HitObjects[0].StartTime);
        HealthProcessor.ApplyBeatmap(beatmap);

        GameplayState = new GameplayState(
            beatmap,
            ruleset,
            mods: mods,
            scoreProcessor: ScoreProcessor,
            healthProcessor: HealthProcessor);

        GameplayState.Score.ScoreInfo.Mods = mods.ToArray();
        DrawableRuleset = ruleset.CreateDrawableRulesetWith(beatmap, mods);
        // Preserve the original rulesets' fixed-step judgement/lifetime processing.
        // FrameStabilityContainer already limits catch-up work to a 10 ms budget;
        // skipping its intermediate steps can skip notes after a browser stall.
        DrawableRuleset.SetFrameStablePlayback(true);
        Clock = new GameplayClockContainer(track, applyOffsets: false, requireDecoupling: true)
        {
            Child = new SkinProvidingContainer(rulesetSkin)
            {
                Child = DrawableRuleset,
            },
        };

        // Same mod instances as the beatmap converter, including their settings.
        foreach (var mod in mods.OfType<IApplicableToTrack>())
            mod.ApplyToTrack(Clock.AdjustmentsFromMods);
        track.BindAdjustments(Clock.AdjustmentsFromMods);
        ScoreProcessor.OnLoadComplete += _ =>
        {
            foreach (var mod in mods.OfType<IApplicableToScoreProcessor>())
                mod.ApplyToScoreProcessor(ScoreProcessor);
        };
        HealthProcessor.OnLoadComplete += _ =>
        {
            foreach (var mod in mods.OfType<IApplicableToHealthProcessor>())
                mod.ApplyToHealthProcessor(HealthProcessor);
        };
        HealthProcessor.Failed += onFail;

        // Match Player's pause contract so the ruleset input manager and the
        // gameplay clock cannot disagree after pausing, resuming or replacing a map.
        ((IBindable<bool>)DrawableRuleset.IsPaused).BindTo(Clock.IsPaused);

        // BrowserGameplaySession replaces Player, so it must preserve Player's
        // judgement pipeline for every ruleset.
        DrawableRuleset.NewResult += applyResult;
        DrawableRuleset.RevertResult += revertResult;

        // Match Player: completion and health must update on the ruleset's clock,
        // not the host clock (which continues during pauses and song changes).
        DrawableRuleset.FrameStableComponents.Children = new Drawable[] { ScoreProcessor, HealthProcessor };
        InternalChild = Clock;
    }

    protected override IReadOnlyDependencyContainer CreateChildDependencies(IReadOnlyDependencyContainer parent)
    {
        var dependencies = new DependencyContainer(base.CreateChildDependencies(parent));
        dependencies.CacheAs<IBeatSyncProvider>(this);
        dependencies.CacheAs(DrawableRuleset);
        dependencies.CacheAs(ScoreProcessor);
        dependencies.CacheAs(HealthProcessor);
        dependencies.CacheAs(GameplayState);
        dependencies.CacheAs<IGameplayClock>(Clock);

        if (DrawableRuleset is IDrawableScrollingRuleset scrolling)
            dependencies.CacheAs(scrolling.ScrollingInfo);

        return dependencies;
    }

    public void Start() => Clock.Reset(StartTime, startClock: true);
    public void Pause() => Clock.Stop();
    public void Resume() => Clock.Start();
    public void Restart() => Clock.Reset(StartTime, startClock: true);
    public void Seek(double time) => Clock.Seek(Math.Max(0, time));

    private bool onFail()
    {
        if (GameplayState.HasPassed || !GameplayState.Mods.OfType<IApplicableFailOverride>().All(m => m.PerformFail()))
            return false;

        GameplayState.HasFailed = true;
        return true;
    }

    private void applyResult(osu.Game.Rulesets.Judgements.JudgementResult result)
    {
        HealthProcessor.ApplyResult(result);
        ScoreProcessor.ApplyResult(result);
        GameplayState.ApplyResult(result);
    }

    private void revertResult(osu.Game.Rulesets.Judgements.JudgementResult result)
    {
        HealthProcessor.RevertResult(result);
        ScoreProcessor.RevertResult(result);
    }

    protected override void Dispose(bool isDisposing)
    {
        if (isDisposing)
        {
            DrawableRuleset.NewResult -= applyResult;
            DrawableRuleset.RevertResult -= revertResult;
            HealthProcessor.Failed -= onFail;
            Clock.Stop();
            Track.UnbindAdjustments(Clock.AdjustmentsFromMods);
            Track.Dispose();
        }

        base.Dispose(isDisposing);
    }
}

